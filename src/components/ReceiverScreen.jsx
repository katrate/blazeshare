import { useState, useCallback, useRef, forwardRef, useImperativeHandle } from 'react'
import JSZip from 'jszip'
import FileItem from './FileItem'
import './ReceiverScreen.css'

const ReceiverScreen = forwardRef(function ReceiverScreen({ socket, roomCode }, ref) {
  const [files, setFiles] = useState([])
  const [texts, setTexts] = useState([])
  const chunksRef = useRef(new Map())
  const foldersRef = useRef(new Map())
  const lastFolderStatus = useRef(0)
  const textsRef = useRef(new Set())

  const handleFileMeta = useCallback(({ fileId, fileName, fileType, fileSize, totalChunks }) => {
    chunksRef.current.set(fileId, [])
    setFiles(prev => [...prev, {
      id: fileId, fileName, fileType, fileSize, totalChunks,
      receivedChunks: 0, status: 'Receiving...', justArrived: true, ready: false,
    }])
  }, [])

  const handleFileChunk = useCallback(({ fileId, chunkIndex, data }) => {
    const arr = new Uint8Array(data)
    const existing = chunksRef.current.get(fileId) || []
    existing[chunkIndex] = arr
    chunksRef.current.set(fileId, existing)

    setFiles(prev => prev.map(f => {
      if (f.id !== fileId) return f
      const received = f.receivedChunks + 1
      const ready = received >= f.totalChunks
      return {
        ...f,
        receivedChunks: received,
        status: ready ? '✅ Ready' : `Receiving... ${Math.round((received / f.totalChunks) * 100)}%`,
        ready,
        justArrived: false,
      }
    }))
  }, [])

  const handleFileCancelled = useCallback(({ fileId }) => {
    setFiles(prev => prev.map(f => f.id === fileId ? { ...f, status: '❌ Cancelled', ready: false } : f))
  }, [])

  // ---- Folder transfer ----
  const handleFolderMeta = useCallback(({ folderId, folderName, fileCount, totalSize }) => {
    foldersRef.current.set(folderId, {
      files: new Map(),
      receivedBytes: 0,
      filesDone: 0,
    })
    setFiles(prev => [...prev, {
      id: folderId, fileName: folderName, fileCount, fileSize: totalSize,
      isFolder: true, receivedBytes: 0, filesDone: 0,
      status: 'Waiting...', justArrived: true, ready: false,
    }])
  }, [])

  const handleFolderFileMeta = useCallback(({ folderId, fileId, path, size, totalChunks }) => {
    const folder = foldersRef.current.get(folderId)
    if (!folder) return
    folder.files.set(fileId, {
      path, size, totalChunks,
      chunks: [], receivedChunks: 0,
    })
    // Zero-byte files send no chunks — count them as complete immediately
    if (totalChunks <= 0) {
      file.completed = true
      folder.filesDone++
      setFiles(prev => prev.map(f => f.id === folderId ? {
        ...f,
        filesDone: folder.filesDone,
        status: folder.filesDone >= f.fileCount ? '✅ Ready' : f.status,
        ready: folder.filesDone >= f.fileCount,
      } : f))
    }
  }, [])

  const handleFolderFileChunk = useCallback(({ folderId, fileId, chunkIndex, data }) => {
    const folder = foldersRef.current.get(folderId)
    if (!folder) return
    const file = folder.files.get(fileId)
    if (!file || file.completed) return

    const arr = new Uint8Array(data)
    file.chunks[chunkIndex] = arr
    file.receivedChunks++
    folder.receivedBytes += arr.byteLength

    let complete = false
    if (file.receivedChunks >= file.totalChunks) {
      file.completed = true
      folder.filesDone++
      complete = true
    }

    // Throttle progress re-renders (final state always forces through)
    if (!complete && Date.now() - lastFolderStatus.current < 150) return
    lastFolderStatus.current = Date.now()

    setFiles(prev => prev.map(f => {
      if (f.id !== folderId) return f
      const done = folder.filesDone >= f.fileCount
      const pct = f.fileSize ? Math.round((folder.receivedBytes / f.fileSize) * 100) : 100
      return {
        ...f,
        receivedBytes: Math.max(f.receivedBytes || 0, folder.receivedBytes),
        filesDone: folder.filesDone,
        status: done ? '✅ Ready' : `Receiving... ${Math.min(pct, 100)}%`,
        ready: done,
        justArrived: false,
      }
    }))
  }, [])

  const handleFolderDone = useCallback(({ folderId }) => {
    const folder = foldersRef.current.get(folderId)
    if (!folder) return
    setFiles(prev => prev.map(f => f.id === folderId ? {
      ...f,
      filesDone: f.fileCount,
      receivedBytes: f.fileSize,
      status: '✅ Ready',
      ready: true,
    } : f))
  }, [])

  const handleFolderCancelled = useCallback(({ folderId }) => {
    foldersRef.current.delete(folderId)
    setFiles(prev => prev.map(f => f.id === folderId ? { ...f, status: '❌ Cancelled', ready: false } : f))
  }, [])

  const handleReceiveText = useCallback(({ textId: id, content }) => {
    if (!id || content == null) return
    if (textsRef.current.has(id)) return
    textsRef.current.add(id)
    setTexts(prev => [...prev, { id, content, copied: false }])
  }, [])

  useImperativeHandle(ref, () => ({
    handleFileMeta,
    handleFileChunk,
    handleFileCancelled,
    handleFolderMeta,
    handleFolderFileMeta,
    handleFolderFileChunk,
    handleFolderDone,
    handleFolderCancelled,
    handleReceiveText,
  }), [handleFileMeta, handleFileChunk, handleFileCancelled, handleFolderMeta,
    handleFolderFileMeta, handleFolderFileChunk, handleFolderDone, handleFolderCancelled, handleReceiveText])

  // ---- Individual file download ----
  const downloadFile = (file) => {
    const allChunks = chunksRef.current.get(file.id)
    if (!allChunks || allChunks.length === 0) return
    const blob = new Blob(allChunks, { type: file.fileType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = file.fileName
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 5000)
    socket.emit('file-downloaded', { room: roomCode, fileId: file.id })
    setFiles(prev => prev.map(f => f.id === file.id ? { ...f, status: '✅ Downloaded' } : f))
  }

  // ---- Folder download: save as a real folder (FSA) or zip (fallback) ----
  const downloadFolder = async (folder) => {
    const data = foldersRef.current.get(folder.id)
    if (!data || data.files.size === 0) return

    const setStatus = (status) =>
      setFiles(prev => prev.map(f => f.id === folder.id ? { ...f, status } : f))

    try {
      if (window.showDirectoryPicker) {
        setStatus('Choose a save location...')
        const root = await window.showDirectoryPicker({ mode: 'readwrite', id: 'blazeshare-folder-save' })
        let i = 0
        for (const [, file] of data.files) {
          const parts = file.path.split('/')
          let dir = root
          for (const part of parts.slice(0, -1)) {
            dir = await dir.getDirectoryHandle(part, { create: true })
          }
          const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true })
          const writable = await fh.createWritable()
          await writable.write(new Blob(file.chunks))
          await writable.close()
          i++
          setFiles(prev => prev.map(f => f.id === folder.id
            ? { ...f, status: `Saving ${i}/${folder.fileCount}...` } : f))
        }
      } else {
        setStatus('Building zip...')
        const zip = new JSZip()
        for (const [, file] of data.files) {
          zip.file(file.path, new Blob(file.chunks))
        }
        const blob = await zip.generateAsync(
          { type: 'blob', compression: 'STORE', streamFiles: true },
          (meta) => {
            setFiles(prev => prev.map(f => f.id === folder.id
              ? { ...f, status: `Building zip ${Math.round(meta.percent)}%` } : f))
          }
        )
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = folder.fileName + '.zip'
        a.click()
        setTimeout(() => URL.revokeObjectURL(url), 5000)
      }
      setStatus('✅ Downloaded')
      socket.emit('folder-downloaded', { room: roomCode, folderId: folder.id })
    } catch (err) {
      if (err?.name === 'AbortError') return
      setStatus('⚠️ Save failed')
    }
  }

  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text.content) }
    catch {
      const ta = document.createElement('textarea')
      ta.value = text.content; document.body.appendChild(ta); ta.select()
      document.execCommand('copy'); ta.remove()
    }
    setTexts(prev => prev.map(t => t.id === text.id ? { ...t, copied: true } : t))
    socket.emit('text-received', { room: roomCode, textId: text.id })
  }

  return (
    <div className="receiver">
      <div className="receiver-panel">
        <h3 className="panel-title">Incoming Files</h3>
        <div className="file-list">
          {files.length === 0 && (
            <div className="empty-state">
              <span className="empty-icon">📡</span>
              <p className="empty-text">Waiting for files...</p>
            </div>
          )}

          {files.map(f => (
            <FileItem key={f.id} file={f} onDownload={f.isFolder ? downloadFolder : downloadFile} isReceiver />
          ))}
        </div>
      </div>

      <div className="receiver-panel">
        <h3 className="panel-title">Incoming Text</h3>
        {texts.length > 0 ? (
          <div className="text-list">
            {texts.map(t => (
              <div key={t.id} className="text-card">
                <div className="text-content">{t.content}</div>
                <div className="text-footer">
                  <button className="copy-btn" onClick={() => copyText(t)}>📋 Copy</button>
                  {t.copied && <span className="copied-badge">Copied!</span>}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="empty-state">
            <span className="empty-icon">💬</span>
            <p className="empty-text">No text yet</p>
          </div>
        )}
      </div>
    </div>
  )
})

export default ReceiverScreen