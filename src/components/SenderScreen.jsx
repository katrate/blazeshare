import { useState, useRef, useCallback } from 'react'
import FileItem from './FileItem'
import './SenderScreen.css'

const CHUNK_SIZE = 64 * 1024

// ---- Fast metadata enumeration (no file contents are read here) ----
async function enumerateEntry(entry, root, out, isCancelled) {
  if (isCancelled?.()) return
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    out.push({ path: root ? root + '/' + entry.name : entry.name, file })
  } else if (entry.isDirectory) {
    const dirReader = entry.createReader()
    let entries
    do {
      entries = await new Promise((resolve) => dirReader.readEntries(resolve))
      for (const child of entries) {
        if (isCancelled?.()) return
        await enumerateEntry(child, root ? root + '/' + entry.name : entry.name, out, isCancelled)
      }
    } while (entries.length > 0)
  }
}

function genId() {
  return crypto.randomUUID?.() || Date.now().toString(36) + Math.random().toString(36).slice(2)
}

export default function SenderScreen({ socket, roomCode, receiverCount, showToast }) {
  const [files, setFiles] = useState([])
  const [text, setText] = useState('')
  const [sentTexts, setSentTexts] = useState([])
  const [preparing, setPreparing] = useState(null)
  const fileInputRef = useRef(null)
  const folderInputRef = useRef(null)
  const chunkReaders = useRef(new Map())
  const lastFolderUpdate = useRef(0)
  const scanCancelRef = useRef(false)

  const cancelScan = useCallback(() => {
    scanCancelRef.current = true
    setPreparing(null)
  }, [])

  const addFile = useCallback((file) => {
    const id = genId()
    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE))

    const fileEntry = {
      id, file, fileName: file.name, fileType: file.type, fileSize: file.size,
      totalChunks, receivedChunks: 0, status: 'Sending...',
    }
    setFiles(prev => [...prev, fileEntry])

    socket.emit('file-meta', {
      room: roomCode, fileId: id, fileName: file.name, fileType: file.type,
      fileSize: file.size, totalChunks,
    })

    let offset = 0, chunkIndex = 0
    const reader = new FileReader()
    const cancel = () => { chunkReaders.current.delete(id) }
    chunkReaders.current.set(id, cancel)

    const sendNext = () => {
      if (!chunkReaders.current.has(id)) return
      const slice = file.slice(offset, offset + CHUNK_SIZE)
      reader.onload = (e) => {
        if (!chunkReaders.current.has(id)) return
        socket.emit('file-chunk', { room: roomCode, fileId: id, chunkIndex, data: e.target.result })
        chunkIndex++
        offset += CHUNK_SIZE
        const pct = Math.min(100, Math.round((offset / file.size) * 100))
        setFiles(prev => prev.map(f => f.id === id ? { ...f, receivedChunks: chunkIndex, status: `${pct}%` } : f))
        if (offset < file.size) sendNext()
        else setFiles(prev => prev.map(f => f.id === id ? { ...f, status: '✅ Sent' } : f))
      }
      reader.readAsArrayBuffer(slice)
    }
    sendNext()
  }, [socket, roomCode])

  const handleFiles = useCallback((fileList) => {
    for (const f of fileList) addFile(f)
  }, [addFile])

  // ---- Stream a folder: show it instantly, then send each file sequentially ----
  const startFolderTransfer = useCallback(async (members, folderName) => {
    if (!members?.length) return

    const folderId = genId()
    const fileCount = members.length
    const totalSize = members.reduce((sum, m) => sum + (m.file?.size || 0), 0)

    // Appear in the list immediately — no zipping, no content reads upfront
    setFiles(prev => [...prev, {
      id: folderId, fileName: folderName, fileCount, fileSize: totalSize,
      isFolder: true, bytesDone: 0, filesDone: 0, status: 'Waiting to send...',
    }])

    socket.emit('folder-meta', { room: roomCode, folderId, folderName, fileCount, totalSize })

    let cancelled = false
    chunkReaders.current.set(folderId, () => { cancelled = true })

    let bytesDone = 0
    let filesDone = 0

    const update = (extraBytes = 0, final = false) => {
      if (!final && Date.now() - lastFolderUpdate.current < 150) return
      lastFolderUpdate.current = Date.now()
      const bytes = Math.min(totalSize, bytesDone + extraBytes)
      const pct = totalSize ? Math.round((bytes / totalSize) * 100) : 100
      setFiles(prev => prev.map(f => f.id === folderId ? {
        ...f,
        bytesDone: Math.max(f.bytesDone || 0, bytes),
        filesDone,
        status: final ? '✅ Sent' : `Sending (${filesDone}/${fileCount}) ${Math.min(pct, 100)}%`,
      } : f))
    }

    const sendFile = (member) => new Promise((resolve) => {
      const file = member.file
      const fileId = genId()
      const size = file?.size || 0
      const totalChunks = Math.max(0, Math.ceil(size / CHUNK_SIZE))

      socket.emit('folder-file-meta', { room: roomCode, folderId, fileId, path: member.path, size, totalChunks })

      if (totalChunks === 0) {
        resolve()
        return
      }

      let offset = 0, chunkIndex = 0
      const reader = new FileReader()
      const next = () => {
        if (cancelled) return resolve()
        const slice = file.slice(offset, offset + CHUNK_SIZE)
        reader.onload = (e) => {
          if (cancelled) return resolve()
          socket.emit('folder-file-chunk', { room: roomCode, folderId, fileId, chunkIndex, data: e.target.result })
          chunkIndex++
          offset += CHUNK_SIZE
          update(offset)
          if (offset < size) next()
          else resolve()
        }
        reader.readAsArrayBuffer(slice)
      }
      next()
    })

    for (let i = 0; i < members.length; i++) {
      if (cancelled) break
      await sendFile(members[i])
      bytesDone += members[i].file?.size || 0
      filesDone++
      update()
    }

    if (cancelled) {
      setFiles(prev => prev.map(f => f.id === folderId ? { ...f, status: '❌ Cancelled' } : f))
    } else {
      socket.emit('folder-done', { room: roomCode, folderId })
      update(0, true)
    }
    chunkReaders.current.delete(folderId)
  }, [socket, roomCode])

  // ---- Folder picker (File System Access API, with webkitdirectory fallback) ----
  const pickFolder = useCallback(async () => {
    const collectHandleFiles = async (handle, isCancelled) => {
      const collected = []
      const walk = async (dir, root) => {
        for await (const entry of dir.values()) {
          if (isCancelled?.()) return
          if (entry.kind === 'file') {
            const file = await entry.getFile()
            Object.defineProperty(file, 'webkitRelativePath', {
              value: root ? root + '/' + entry.name : entry.name,
            })
            collected.push(file)
          } else if (entry.kind === 'directory') {
            await walk(entry, root ? root + '/' + entry.name : entry.name)
          }
        }
      }
      await walk(handle, handle.name)
      return collected
    }

    if (window.showDirectoryPicker) {
      try {
        const handle = await window.showDirectoryPicker()
        scanCancelRef.current = false
        setPreparing({ percent: null, label: 'Scanning folder...', cancellable: true })
        const files = await collectHandleFiles(handle, () => scanCancelRef.current)
        if (scanCancelRef.current) return
        if (files.length === 0) { showToast('Folder is empty', 'info'); return }
        await startFolderTransfer(
          files.map(f => ({ path: f.webkitRelativePath || f.name, file: f })),
          handle.name
        )
        showToast(`📁 ${handle.name} added — streaming files`, 'success')
      } catch (err) {
        if (err?.name === 'AbortError' || scanCancelRef.current) return
        showToast('Failed to read folder', 'error')
      } finally {
        setPreparing(null)
      }
      return
    }
    folderInputRef.current?.click()
  }, [startFolderTransfer, showToast])

  // ---- Folder input handler (webkitdirectory fallback) ----
  const handleFolderInput = useCallback(async (e) => {
    const files = e.target.files
    e.target.value = ''
    if (!files || files.length === 0) {
      showToast('Nothing found in that folder', 'error')
      return
    }

    setPreparing({ percent: null, label: 'Setting up folder...' })
    try {
      const firstPath = files[0].webkitRelativePath || files[0].name
      const folderName = firstPath.split('/')[0] || 'folder'
      const members = Array.from(files).map(f => ({ path: f.webkitRelativePath || f.name, file: f }))
      await startFolderTransfer(members, folderName)
      showToast(`📁 ${folderName} added — streaming files`, 'success')
    } catch (err) {
      showToast('Failed to read folder', 'error')
    } finally {
      setPreparing(null)
    }
  }, [startFolderTransfer, showToast])

  // ---- Drag-and-drop handler ----
  const handleDrop = useCallback(async (e) => {
    e.preventDefault()
    if (!e.dataTransfer.items?.length) return

    // Quick metadata-only check for a directory
    let hasFolder = false
    const dropItems = Array.from(e.dataTransfer.items)
    for (const item of dropItems) {
      const entry = item.webkitGetAsEntry?.()
      if (entry?.isDirectory) { hasFolder = true; break }
    }

    if (!hasFolder) {
      if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files)
      return
    }

    scanCancelRef.current = false
    setPreparing({ percent: null, label: 'Scanning dropped items...', cancellable: true })
    try {
      const members = []
      const standaloneFiles = []
      for (const item of dropItems) {
        if (scanCancelRef.current) return
        const entry = item.webkitGetAsEntry?.()
        if (!entry) {
          const file = item.getAsFile?.()
          if (file) standaloneFiles.push(file)
          continue
        }
        if (entry.isDirectory) {
          await enumerateEntry(entry, null, members, () => scanCancelRef.current)
        } else {
          const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
          standaloneFiles.push(file)
        }
      }
      if (scanCancelRef.current) return

      if (members.length > 0) {
        const folderName = members[0].path.split('/')[0] || 'folder'
        await startFolderTransfer(members, folderName)
        showToast(`📁 ${folderName} added — streaming files`, 'success')
      }
      if (standaloneFiles.length > 0) {
        handleFiles(standaloneFiles)
      }
    } catch (err) {
      if (scanCancelRef.current) return
      showToast('Failed to process dropped items', 'error')
    } finally {
      setPreparing(null)
    }
  }, [handleFiles, startFolderTransfer, showToast])

  const removeFile = useCallback((file) => {
    socket.emit('cancel-file', { room: roomCode, fileId: file.id })
    chunkReaders.current.delete(file.id)
    setFiles(prev => prev.filter(f => f.id !== file.id))
  }, [socket, roomCode])

  const handleSendText = () => {
    const content = text.trim()
    if (!content) { showToast('Type something first!', 'info'); return }
    if (content.length > 100000) { showToast('Text too long!', 'error'); return }
    const textId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
    socket.emit('share-text', { room: roomCode, textId, content, timestamp: Date.now() })
    setSentTexts(prev => [...prev, { id: textId, chars: content.length, status: '📤 sent' }])
    setText('')
  }

  const folderFiles = files.filter(f => f.isFolder)
  const regularFiles = files.filter(f => !f.isFolder)

  return (
    <div className="sender">
      <div className="sender-panel files-panel">
        <h3 className="panel-title">Files &amp; Folders</h3>
        <div className="drop-zone" onDrop={handleDrop} onDragOver={e => e.preventDefault()}>
          <div className="drop-icon">📁</div>
          <p className="drop-text">Drop files or folders, or <strong>browse</strong></p>
          <p className="drop-hint">No size limit · folders streamed file-by-file</p>
          <div className="browse-buttons">
            <button className="browse-btn upload-btn" onClick={() => fileInputRef.current?.click()}>
              ⬆️ Upload Anything
            </button>
            <button className="folder-link" onClick={pickFolder}>
              📁 or choose a folder
            </button>
          </div>
          <input ref={fileInputRef} type="file" multiple hidden
            onChange={e => { handleFiles(e.target.files); e.target.value = '' }} />
          <input ref={folderInputRef} type="file" multiple hidden
            {...{ webkitdirectory: '', directory: '' }}
            onChange={handleFolderInput} />
        </div>

        {/* Preparing overlay (scanning only — no zipping) */}
        {preparing && (
          <div className="zipping-overlay">
            <div className="zipping-card">
              <div className="zipping-spinner">
                <svg className="zipping-spinner-ring" viewBox="0 0 50 50">
                  <circle className="zipping-spinner-bg" cx="25" cy="25" r="20" fill="none" strokeWidth="4" />
                  <circle className="zipping-spinner-arc" cx="25" cy="25" r="20" fill="none" strokeWidth="4"
                    strokeDasharray={2 * Math.PI * 20}
                    strokeDashoffset={preparing.percent == null ? 2 * Math.PI * 20 * 0.8 : 2 * Math.PI * 20 * (1 - preparing.percent / 100)} />
                </svg>
                <span className="zipping-icon">📦</span>
              </div>
              <p className="zipping-label">{preparing.label}</p>
              {preparing.percent != null && (
                <div className="zipping-bar-track">
                  <div className="zipping-bar-fill" style={{ width: `${preparing.percent}%` }} />
                </div>
              )}
              {preparing.cancellable && (
                <button className="zipping-cancel-btn" onClick={cancelScan}>Cancel</button>
              )}
            </div>
          </div>
        )}

        <div className="file-list">
          {/* Folders */}
          {folderFiles.map(f => (
            <FileItem key={f.id} file={f} onRemove={removeFile} />
          ))}

          {/* Regular files */}
          {regularFiles.map(f => (
            <FileItem key={f.id} file={f} onRemove={removeFile} />
          ))}

          {files.length === 0 && (
            <div className="file-list-empty">
              <p>No files added yet</p>
            </div>
          )}
        </div>
      </div>

      <div className="sender-panel text-panel">
        <h3 className="panel-title">Text</h3>
        <textarea className="text-area" placeholder="Type or paste something..." rows={5}
          value={text} onChange={e => setText(e.target.value)}
          onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') handleSendText() }} />
        <div className="text-actions">
          <span className="char-count">{text.length || ''}</span>
          <button className="send-text-btn" onClick={handleSendText}>Send ↲</button>
        </div>
        <div className="sent-texts">
          {sentTexts.map(t => (
            <div key={t.id} className="text-item">
              <span>📝</span>
              <span>{t.chars} chars</span>
              <span>{t.status}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}