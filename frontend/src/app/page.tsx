'use client';

import { useState, useRef } from 'react';

// modern browsers can handle 64kb chunks so the fix to the SCTP message was too strict
//const CHUNK_SIZE = 16384;
//const BUFFER_THRESHOLD = 65536; // 64 KB - must be set on the channel before sending

const CHUNK_SIZE = 65536;
const BUFFER_THRESHOLD = 8388608;
type PeerConnectionMap = Map<string, RTCPeerConnection>;
type DataChannelMap = Map<string, RTCDataChannel>;

interface FileData {
  id: string;
  name: string;
  size: number;
  file: File;
}

interface FileMetadata {
  id: string;
  name: string;
  size: number;
}

interface DownloadStatus {
  progress: number;
  name: string;
  status: 'downloading' | 'completed';
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export default function Home() {
  const [roomCode, setRoomCode] = useState('');
  const [inputCode, setInputCode] = useState('');
  const [status, setStatus] = useState('Disconnected');
  const [transferLog, setTransferLog] = useState<string[]>([]);
  const [isHostRole, setIsHostRole] = useState<boolean | null>(null);
  const [hostFiles, setHostFiles] = useState<FileData[]>([]);
  const [availableFiles, setAvailableFiles] = useState<FileMetadata[]>([]);
  const [downloads, setDownloads] = useState<Record<string, DownloadStatus>>({});

  const socketRef = useRef<WebSocket | null>(null);
  const activeRoomCodeRef = useRef<string>('');
  const peersRef = useRef<PeerConnectionMap>(new Map());
  const controlChannelsRef = useRef<DataChannelMap>(new Map());
  const hostFilesRef = useRef<FileData[]>([]);
  const roleRef = useRef<'host' | 'guest' | null>(null);
  const keepAliveRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // saves on device immediately skipping horrendously inneficient memory wise download
  const fileWritersRef = useRef<Map<string, FileSystemWritableFileStream>>(new Map());
  // saves in RAM first - used if not supporting file API
  const unsupportedFilesRef = useRef<Map<string, Uint8Array[]>>(new Map());

  const addLog = (msg: string) => setTransferLog((prev) => [...prev, msg]);

  const broadcastFileList = (files: FileData[]) => {
    const metadata = files.map(f => ({ id: f.id, name: f.name, size: f.size }));
    controlChannelsRef.current.forEach(dc => {
      if (dc.readyState === 'open') {
        dc.send(JSON.stringify({ type: 'file-list', files: metadata }));
      }
    });
  };

  const handleFilesAdded = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!e.target.files) return;
    const newFiles = Array.from(e.target.files).map(file => ({
      id: Math.random().toString(36).substring(2, 10),
      name: file.name,
      size: file.size,
      file
    }));

    const updated = [...hostFilesRef.current, ...newFiles];
    hostFilesRef.current = updated;
    setHostFiles(updated);
    broadcastFileList(updated);
  };

  const removeFile = (fileId: string) => {
    const updated = hostFilesRef.current.filter(f => f.id !== fileId);
    hostFilesRef.current = updated;
    setHostFiles(updated);
    broadcastFileList(updated);
    addLog(`Removed file from catalog`);
  };

  const createPeerConnection = (targetId: string, isHost: boolean) => {
    const peer = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        {
          urls: 'turn:openrelay.metered.ca:80',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:openrelay.metered.ca:443',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        },
        {
          urls: 'turn:openrelay.metered.ca:443?transport=tcp',
          username: 'openrelayproject',
          credential: 'openrelayproject'
        }
      ]
    });

    peersRef.current.set(targetId, peer);

    peer.onicecandidate = (event) => {
      if (event.candidate) {
        socketRef.current?.send(JSON.stringify({
          type: 'signal',
          code: activeRoomCodeRef.current,
          targetId: targetId,
          data: { candidate: event.candidate }
        }));
      }
    };

    if (isHost) {
      addLog(`Connecting to peer: ${targetId.substring(0, 6)}...`);
      const dc = peer.createDataChannel('control');
      setupControlChannel(dc, targetId, true);
    } else {
      peer.ondatachannel = (event) => {
        const channel = event.channel;
        if (channel.label === 'control') {
          addLog('Connected to host data channel');
          setupControlChannel(channel, targetId, false);
        } else {
          setupFileReceiverChannel(channel);
        }
      };
    }

    return peer;
  };

  const setupControlChannel = (dc: RTCDataChannel, targetId: string, isHost: boolean) => {
    controlChannelsRef.current.set(targetId, dc);

    dc.onopen = () => {
      setStatus('Connected directly to peer');
      if (isHost) {
        dc.send(JSON.stringify({
          type: 'file-list',
          files: hostFilesRef.current.map(f => ({ id: f.id, name: f.name, size: f.size }))
        }));
        addLog(`Sent file list to peer ${targetId.substring(0, 6)} (${hostFilesRef.current.length} file(s))`);
      }
    };

    dc.onclose = () => {
      addLog(`Connection closed with peer ${targetId.substring(0, 6)}`);
      peersRef.current.delete(targetId);
      controlChannelsRef.current.delete(targetId);
    };

    dc.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string);
        if (msg.type === 'file-list') {
          setAvailableFiles(msg.files);
          addLog(`Updated file list received: ${msg.files.length} item(s) available`);
        }
        if (msg.type === 'request-file' && isHost) {
          const requestedFile = hostFilesRef.current.find(f => f.id === msg.fileId);
          if (requestedFile) {
            startFileTransfer(targetId, requestedFile);
          }
        }
      } catch (e) {
        console.error('Error handling control channel message:', e);
      }
    };
  };

  const startFileTransfer = async (guestId: string, fileData: FileData) => {
    const peer = peersRef.current.get(guestId);
    if (!peer) return;

    const fileDc = peer.createDataChannel(`file_${fileData.id}_${Math.random().toString(36).substr(2, 5)}`);
    fileDc.binaryType = 'arraybuffer';
    fileDc.bufferedAmountLowThreshold = BUFFER_THRESHOLD;

    fileDc.onopen = async () => {
      addLog(`Sending file: ${fileData.name}`);
      fileDc.send(JSON.stringify({ type: 'file-start', id: fileData.id, name: fileData.name, size: fileData.size }));

      const reader = fileData.file.stream().getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        let offset = 0;
        while (offset < value.length) {
          if (fileDc.bufferedAmount > fileDc.bufferedAmountLowThreshold) {
            await new Promise<void>((resolve) => {
              fileDc.onbufferedamountlow = () => {
                fileDc.onbufferedamountlow = null;
                resolve();
              };
            });
          }
          if (fileDc.readyState !== 'open') break;
          const chunk = value.slice(offset, offset + CHUNK_SIZE);
          fileDc.send(chunk.buffer);
          offset += CHUNK_SIZE;
        }
      }

      addLog(`Successfully sent: ${fileData.name}`);
      setTimeout(() => fileDc.close(), 1000);
    };
  };

  const setupFileReceiverChannel = (dc: RTCDataChannel) => {
    dc.binaryType = 'arraybuffer';

    let currentSize = 0;
    let expectedSize = 0;
    let fileName = '';
    let fileId = '';

    dc.onmessage = async (event) => {
      if (typeof event.data === 'string') {
        try {
          const meta = JSON.parse(event.data);
          if (meta.type === 'file-start') {
            fileId = meta.id;
            fileName = meta.name;
            expectedSize = meta.size;
            currentSize = 0;
            setDownloads(prev => ({ ...prev, [fileId]: { progress: 0, name: fileName, status: 'downloading' } }));
            addLog(`Receiving file: ${fileName}`);
          }
        } catch (e) {
          console.error('Error parsing file metadata:', e);
        }
      } else if (event.data instanceof ArrayBuffer) {
        currentSize += event.data.byteLength;

        const pct = Math.min(Math.round((currentSize / expectedSize) * 100), 100);

        const writable = fileWritersRef.current.get(fileId);
        const unsupportedWritable = unsupportedFilesRef.current.get(fileId);
        if(writable)  {
          await writable.write(event.data);

          setDownloads(prev => {
            if(prev[fileId]?.progress === pct) return prev;
            return { ...prev, [fileId]: { progress: pct, name: fileName, status: 'downloading' } };
          })

          if (currentSize >= expectedSize) {
            await writable.close();
            fileWritersRef.current.delete(fileId);
            
            setDownloads(prev => ({ ...prev, [fileId]: { progress: 100, name: fileName, status: 'completed' } }));
            addLog(`Successfully downloaded and saved: ${fileName}`);
          }
        } // version for strict browsers such as safari or firefox
        else if(unsupportedWritable){
          unsupportedWritable.push(new Uint8Array(event.data));

          if(currentSize >= expectedSize){
            // reconstructing the file from RAM
            const fileBlob = new Blob(unsupportedWritable as BlobPart[], { type: 'application/octet-stream' });
            const downloadUrl = URL.createObjectURL(fileBlob);
            const a = document.createElement('a');
            a.href = downloadUrl;
            a.download = fileName;
            a.click();
            URL.revokeObjectURL(downloadUrl);
          }
          // crucial to release RAM immediately after the file is being saved on device
          unsupportedFilesRef.current.delete(fileId);  

          setDownloads(prev => {
            if(prev[fileId]?.progress === pct) return prev;
            return { ...prev, [fileId]: { progress: pct, name: fileName, status: 'downloading' } };
          });
          addLog(`Successfully downloaded via fallback: ${fileName}`);
        }
      }
    };
  };

  const requestDownload = async (fileId: string) => {
    const fileMeta = availableFiles.find(f => f.id === fileId);
    const suggestedFileName = fileMeta ? fileMeta.name : 'downloaded_file';
    try {
      // 1. Prompt user to choose where to save the file

      // if not having showSafeFilePicker in window - we use in RAM storage for unsupported browsers 
      if (!('showSaveFilePicker' in window)) {
        console.error("This browser does not support the File System Access API - saving in RAM");
        unsupportedFilesRef.current.set(fileId, []);
        const dc = Array.from(controlChannelsRef.current.values())[0];
        if (dc && dc.readyState === 'open') {
          dc.send(JSON.stringify({ type: 'request-file', fileId }));

        }
        return; 
      }
      // ignore the strict rules in ts that produced a false positive on vercel app
      const handle = await (window as any).showSaveFilePicker({
        suggestedName: suggestedFileName
      });
      
      // 2. Open a writable stream directly to the hard drive
      const writable = await handle.createWritable();
      
      // 3. Save it to the ref so the receiver function can find it
      fileWritersRef.current.set(fileId, writable);

      const dc = Array.from(controlChannelsRef.current.values())[0];
      if (dc && dc.readyState === 'open') {
        dc.send(JSON.stringify({ type: 'request-file', fileId }));
      }
    } catch (err) {

    }
  };

  const requestAllDownloads = () => availableFiles.forEach(f => requestDownload(f.id));

  const redownload = (fileId: string) => {
    setDownloads(prev => {
      const updated = { ...prev };
      delete updated[fileId];
      return updated;
    });
    setTimeout(() => requestDownload(fileId), 50);
  };

  const connectWebSocket = (role: 'host' | 'guest', onConnectedAction: (ws: WebSocket) => void) => {
    setIsHostRole(role === 'host');
    roleRef.current = role;

    if (socketRef.current && socketRef.current.readyState === WebSocket.OPEN) {
      onConnectedAction(socketRef.current);
      return;
    }

    const backendUrl = process.env.NEXT_PUBLIC_WS_URL || 'ws://localhost:3000/ws';
    const ws = new WebSocket(backendUrl);
    socketRef.current = ws;

    ws.onopen = () => {
      setStatus('Connected to server');
      onConnectedAction(ws);

      if (keepAliveRef.current) clearInterval(keepAliveRef.current);
        keepAliveRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

    ws.onclose = () => {
      setStatus('Disconnected');
      if (keepAliveRef.current) {
        clearInterval(keepAliveRef.current);
        keepAliveRef.current = null;
      }
    };

    ws.onmessage = async (event) => {
      const msg = JSON.parse(event.data as string);

      if (msg.type === 'room-created') {
        setRoomCode(msg.code);
        activeRoomCodeRef.current = msg.code;
        setStatus('Room Created');
      }

      if (msg.type === 'joined-room' && msg.success) setStatus('Joined room! Waiting for host...');

      if (msg.type === 'guest-joined') {
        setStatus('Peer connected');
        const guestId = msg.guestId;
        const peer = createPeerConnection(guestId, true);
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        ws.send(JSON.stringify({ type: 'signal', code: activeRoomCodeRef.current, targetId: guestId, data: { offer } }));
      }

      if (msg.type === 'signal') {
        const senderId = msg.from;
        let peer = peersRef.current.get(senderId);

        if (!peer && roleRef.current === 'guest') peer = createPeerConnection(senderId, false);
        if (!peer) return;

        if (msg.data.offer) {
          await peer.setRemoteDescription(new RTCSessionDescription(msg.data.offer));
          const answer = await peer.createAnswer();
          await peer.setLocalDescription(answer);
          ws.send(JSON.stringify({ type: 'signal', code: activeRoomCodeRef.current, targetId: senderId, data: { answer } }));
        } else if (msg.data.answer) {
          await peer.setRemoteDescription(new RTCSessionDescription(msg.data.answer));
        } else if (msg.data.candidate) {
          await peer.addIceCandidate(new RTCIceCandidate(msg.data.candidate)).catch(() => {});
        }
      }
    };
  };

  const handleJoinRoom = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const code = inputCode.trim().toUpperCase();
    if (!code) return;
    activeRoomCodeRef.current = code;
    connectWebSocket('guest', (ws) => ws.send(JSON.stringify({ type: 'join-room', code })));
  };

  const isPeerConnected = status.toLowerCase().includes('peer');

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:py-12 w-full">
      <header className="border-b border-border pb-4 mb-6 flex items-baseline justify-between gap-4">
        <h1 className="text-base font-bold">CodeDrop</h1>
        <span className={`text-xs ${isPeerConnected ? 'text-ok' : 'text-muted'}`}>{status}</span>
      </header>

      {isHostRole === null && (
        <div>
          <p className="text-sm text-muted mb-6">Send files directly between browsers.</p>

          <button
            type="button"
            onClick={() => connectWebSocket('host', (ws) => ws.send(JSON.stringify({ type: 'create-room' })))}
            className="btn btn-primary w-full sm:w-auto"
          >
            Create room
          </button>

          <div className="mt-6 pt-6 border-t border-border">
            <label htmlFor="room-code-input" className="block text-xs text-muted mb-2">
              Or join a room
            </label>
            <form onSubmit={handleJoinRoom} className="flex gap-2">
              <input
                id="room-code-input"
                type="text"
                placeholder="Room code"
                value={inputCode}
                onChange={(e) => setInputCode(e.target.value)}
                className="input font-mono flex-1 uppercase tracking-wider"
              />
              <button type="submit" className="btn">
                Join
              </button>
            </form>
          </div>
        </div>
      )}

      {isHostRole !== null && (
        <div className="border border-border bg-surface rounded-[2px] px-4 py-3 mb-6 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2">
            {roomCode ? (
              <>
                <span className="text-xs text-muted">Room code</span>
                <span className="text-base font-mono font-bold tracking-wider select-all">{roomCode}</span>
              </>
            ) : isHostRole ? (
              <span className="text-xs text-muted">Creating room...</span>
            ) : (
              <>
                <span className="text-xs text-muted">Room</span>
                <span className="text-sm font-mono font-bold tracking-wider">{inputCode.trim().toUpperCase()}</span>
              </>
            )}
          </div>
          <span className="text-xs text-muted">{isHostRole ? 'Sender' : 'Receiver'}</span>
        </div>
      )}

      {isHostRole === true && (
        <div>
          <label className="block border border-dashed border-border rounded-[2px] p-4 text-center cursor-pointer hover:border-fg mb-6">
            <span className="text-sm">Add files</span>
            <input type="file" multiple onChange={handleFilesAdded} className="hidden" />
          </label>

          <section>
            <h2 className="text-xs text-muted mb-3">Shared files ({hostFiles.length})</h2>
            {hostFiles.length === 0 ? (
              <p className="text-xs text-muted">No files added yet.</p>
            ) : (
              <ul className="border border-border rounded-[2px] divide-y divide-border">
                {hostFiles.map((f) => (
                  <li key={f.id} className="px-4 py-3 flex items-center justify-between gap-4">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm truncate" title={f.name}>
                        {f.name}
                      </p>
                      <p className="text-xs text-muted">{formatSize(f.size)}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeFile(f.id)}
                      className="text-xs text-muted hover:text-danger cursor-pointer shrink-0"
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {isHostRole === false && (
        <div>
          <div className="flex items-center justify-between gap-4 mb-3">
            <h2 className="text-xs text-muted">Available files ({availableFiles.length})</h2>
            {availableFiles.length > 1 && (
              <button type="button" onClick={requestAllDownloads} className="btn">
                Download all
              </button>
            )}
          </div>

          {availableFiles.length === 0 ? (
            <p className="text-xs text-muted border border-border rounded-[2px] p-6 text-center">
              Waiting for host to share files...
            </p>
          ) : (
            <ul className="border border-border rounded-[2px] divide-y divide-border">
              {availableFiles.map((f) => {
                const dStatus = downloads[f.id];
                return (
                  <li key={f.id} className="px-4 py-3">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm truncate" title={f.name}>
                          {f.name}
                        </p>
                        <p className="text-xs text-muted">{formatSize(f.size)}</p>
                      </div>

                      <div className="shrink-0 flex items-center gap-3">
                        {dStatus?.status === 'completed' ? (
                          <>
                            <span className="text-xs text-ok">Saved</span>
                            <button
                              type="button"
                              onClick={() => redownload(f.id)}
                              className="text-xs text-muted hover:text-fg cursor-pointer"
                            >
                              Again
                            </button>
                          </>
                        ) : dStatus?.status === 'downloading' ? (
                          <span className="text-xs text-muted tabular-nums">{dStatus.progress}%</span>
                        ) : (
                          <button type="button" onClick={() => requestDownload(f.id)} className="btn">
                            Download
                          </button>
                        )}
                      </div>
                    </div>

                    {dStatus && dStatus.status === 'downloading' && (
                      <div className="mt-2 h-0.5 w-full bg-border">
                        <div className="h-full bg-fg" style={{ width: `${dStatus.progress}%` }} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {(isHostRole !== null || transferLog.length > 0) && (
        <section className="mt-8 pt-5 border-t border-border">
          <h2 className="text-xs text-muted mb-2">Log</h2>
          <div className="border border-border bg-surface rounded-[2px] p-3 max-h-40 overflow-y-auto font-mono text-xs text-muted space-y-1">
            {transferLog.length === 0 ? (
              <p>No activity yet.</p>
            ) : (
              transferLog.map((log, idx) => (
                <p key={idx} className="break-words">
                  {log}
                </p>
              ))
            )}
          </div>
        </section>
      )}
    </div>
  );
}