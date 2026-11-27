import { cleanMPF, scanFileForMpf } from './jpeg-mpf.js';

function init() {
    const selectDirBtn = document.getElementById('selectDirBtn');
    const selectDirLabel = document.getElementById('selectDirLabel');
    const rescanBtn = document.getElementById('rescanBtn');
    const cleanBtn = document.getElementById('cleanBtn');
    const cancelBtn = document.getElementById('cancelBtn');
    const fileInput = document.getElementById('fileInput');
    const statusText = document.getElementById('statusText');
    const progressContainer = document.getElementById('progressContainer');
    const progressBar = document.getElementById('progressBar');
    const statsRow = document.getElementById('statsRow');
    const totalFilesEl = document.getElementById('totalFiles');
    const mpfFilesEl = document.getElementById('mpfFiles');
    const fileListContainer = document.getElementById('fileListContainer');
    const fileListEl = document.getElementById('fileList');

    const supportsDirectoryPicker = typeof window.showDirectoryPicker === 'function';

    let directoryHandle = null;
    let filesWithMpf = [];
    let isBusy = false;
    let activeAbortController = null;

    function isJpegFileName(name) {
        const lower = name.toLowerCase();
        return lower.endsWith('.jpg') || lower.endsWith('.jpeg');
    }

    function formatBytes(bytes) {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    function setStatusMessage(text, isError = false) {
        statusText.textContent = text;
        statusText.classList.toggle('status-error', isError);
    }

    function setProgress(percent, indeterminate = false) {
        if (indeterminate) {
            progressBar.classList.add('indeterminate');
            progressBar.style.width = '';
            progressBar.removeAttribute('aria-valuenow');
            return;
        }
        progressBar.classList.remove('indeterminate');
        const clamped = Math.max(0, Math.min(100, Math.round(percent)));
        progressBar.style.width = `${clamped}%`;
        progressBar.setAttribute('aria-valuenow', String(clamped));
    }

    function beginOperation() {
        isBusy = true;
        activeAbortController = new AbortController();
        selectDirBtn.disabled = true;
        rescanBtn.disabled = true;
        cleanBtn.disabled = true;
        cancelBtn.hidden = false;
        cancelBtn.disabled = false;
        return activeAbortController.signal;
    }

    function endOperation() {
        isBusy = false;
        activeAbortController = null;
        selectDirBtn.disabled = false;
        rescanBtn.hidden = !supportsDirectoryPicker || !directoryHandle;
        rescanBtn.disabled = false;
        cancelBtn.hidden = true;
        cancelBtn.disabled = false;
        cleanBtn.disabled = filesWithMpf.length === 0;
    }

    function resetScanUi() {
        filesWithMpf = [];
        totalFilesEl.textContent = '0';
        mpfFilesEl.textContent = '0';
        fileListEl.innerHTML = '';
        fileListContainer.hidden = true;
        statsRow.hidden = false;
        cleanBtn.disabled = true;
        cleanBtn.textContent = 'Clean MPF Data';
        progressContainer.hidden = false;
        setProgress(0, false);
    }

    function appendMpfEntry({ handle = null, file = null, name, hasGainMap, hasMotionPhoto }) {
        fileListContainer.hidden = false;

        const li = document.createElement('li');
        const nameSpan = document.createElement('span');
        nameSpan.className = 'file-name';
        nameSpan.textContent = name;

        const badgeSpan = document.createElement('span');
        const notes = [];
        if (hasGainMap) notes.push('HDR');
        if (hasMotionPhoto) notes.push('Motion');

        if (notes.length > 0) {
            badgeSpan.className = 'file-badge warning-note';
            badgeSpan.textContent = `Has MPF · ${notes.join(' + ')}`;
            badgeSpan.title =
                'Cleaning strips APP2 MPF data, which also removes embedded HDR gain map or motion metadata.';
        } else {
            badgeSpan.className = 'file-badge';
            badgeSpan.textContent = 'Has MPF';
        }

        li.appendChild(nameSpan);
        li.appendChild(badgeSpan);
        fileListEl.appendChild(li);

        filesWithMpf.push({
            handle,
            file,
            name,
            hasGainMap,
            hasMotionPhoto,
            badgeEl: badgeSpan,
        });
        mpfFilesEl.textContent = String(filesWithMpf.length);
    }

    // IndexedDB helpers for persistent folder handles
    const dbPromise = supportsDirectoryPicker
        ? new Promise((resolve, reject) => {
              const req = indexedDB.open('mpf-store', 1);
              req.onupgradeneeded = e => e.target.result.createObjectStore('handles');
              req.onsuccess = e => resolve(e.target.result);
              req.onerror = () => reject(req.error);
          })
        : null;

    async function saveHandle(handle) {
        if (!dbPromise) return;
        const db = await dbPromise;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('handles', 'readwrite');
            tx.objectStore('handles').put(handle, 'lastDir');
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
    }

    async function loadHandle() {
        if (!dbPromise) return null;
        try {
            const db = await dbPromise;
            return await new Promise(resolve => {
                const tx = db.transaction('handles', 'readonly');
                const req = tx.objectStore('handles').get('lastDir');
                req.onsuccess = () => resolve(req.result || null);
                req.onerror = () => resolve(null);
            });
        } catch {
            return null;
        }
    }

    async function clearHandle() {
        if (!dbPromise) return;
        try {
            const db = await dbPromise;
            await new Promise(resolve => {
                const tx = db.transaction('handles', 'readwrite');
                tx.objectStore('handles').delete('lastDir');
                tx.oncomplete = resolve;
                tx.onerror = resolve;
            });
        } catch {
            // Ignore cleanup failure
        }
    }

    async function collectJpegHandles(dirHandle, pathPrefix, signal, onProgress) {
        const entries = [];
        let lastUiUpdate = 0;

        async function walk(handle, prefix) {
            for await (const entry of handle.values()) {
                if (signal.aborted) {
                    throw new DOMException('Aborted', 'AbortError');
                }
                if (entry.kind === 'file') {
                    if (isJpegFileName(entry.name)) {
                        entries.push({ handle: entry, path: prefix + entry.name });
                    }
                } else if (entry.kind === 'directory') {
                    await walk(entry, prefix + entry.name + '/');
                }

                const now = performance.now();
                if (now - lastUiUpdate >= 80) {
                    lastUiUpdate = now;
                    onProgress(entries.length);
                }
            }
        }

        await walk(dirHandle, pathPrefix);
        onProgress(entries.length);
        return entries;
    }

    async function scanEntries(items, buildEntryMeta, signal) {
        let scannedCount = 0;
        let unreadableCount = 0;
        let lastUiUpdate = 0;

        setProgress(0, false);

        for (let i = 0; i < items.length; i++) {
            if (signal.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }

            const item = items[i];
            try {
                const { file, handle, name } = await buildEntryMeta(item);
                const scan = await scanFileForMpf(file);
                scannedCount++;

                if (scan.hasMpf) {
                    appendMpfEntry({
                        handle,
                        file: handle ? null : file,
                        name,
                        hasGainMap: scan.hasGainMap,
                        hasMotionPhoto: scan.hasMotionPhoto,
                    });
                }
            } catch (err) {
                if (err?.name === 'AbortError') throw err;
                unreadableCount++;
                console.error('Error reading file during scan:', item, err);
            }

            const now = performance.now();
            if (now - lastUiUpdate >= 50 || i === items.length - 1) {
                lastUiUpdate = now;
                totalFilesEl.textContent = String(scannedCount);
                const pct = items.length > 0 ? ((i + 1) / items.length) * 100 : 100;
                setProgress(pct, false);
                setStatusMessage(`Scanning JPEGs... (${i + 1}/${items.length} checked)`);
            }
        }

        return { scannedCount, unreadableCount };
    }

    async function scanDirectory(dirHandle) {
        if (isBusy) return;
        const signal = beginOperation();
        resetScanUi();
        setProgress(0, true);
        setStatusMessage('Discovering JPEG files...');

        let totalDiscovered = 0;
        let scannedCount = 0;

        try {
            const jpegEntries = await collectJpegHandles(dirHandle, '', signal, count => {
                totalDiscovered = count;
                setStatusMessage(`Discovering JPEG files... (${count} found)`);
            });
            totalDiscovered = jpegEntries.length;

            if (jpegEntries.length === 0) {
                setStatusMessage('Scan complete. No JPEG files found in this folder.');
                return;
            }

            const result = await scanEntries(
                jpegEntries,
                async entry => ({
                    file: await entry.handle.getFile(),
                    handle: entry.handle,
                    name: entry.path,
                }),
                signal
            );
            scannedCount = result.scannedCount;

            const skippedNote =
                result.unreadableCount > 0 ? ` (${result.unreadableCount} unreadable skipped)` : '';
            if (filesWithMpf.length > 0) {
                setStatusMessage(
                    `Scan complete. Found ${filesWithMpf.length} file${filesWithMpf.length === 1 ? '' : 's'} with MPF data across ${scannedCount} JPEGs${skippedNote}.`
                );
            } else {
                setStatusMessage(
                    `Scan complete. No MPF data found in ${scannedCount} JPEGs${skippedNote}.`
                );
            }
        } catch (err) {
            if (err?.name === 'AbortError') {
                setStatusMessage(
                    `Scan cancelled${totalDiscovered > 0 ? ` (${scannedCount}/${totalDiscovered} checked)` : ''}. Found ${filesWithMpf.length} with MPF.`
                );
            } else if (err?.name === 'NotFoundError') {
                if (dirHandle === directoryHandle) {
                    directoryHandle = null;
                    await clearHandle();
                }
                setStatusMessage('Selected folder could not be found. Please choose another folder.', true);
            } else {
                console.error('Error scanning directory:', err);
                setStatusMessage(`Error scanning folder: ${err?.message || 'Unknown error'}`, true);
            }
        } finally {
            progressContainer.hidden = true;
            setProgress(0, false);
            endOperation();
        }
    }

    async function scanSelectedFiles(selectedFiles) {
        if (isBusy) return;
        const jpegs = selectedFiles.filter(file => isJpegFileName(file.name));
        if (jpegs.length === 0) {
            setStatusMessage('No .jpg or .jpeg files were selected.', true);
            return;
        }

        const signal = beginOperation();
        resetScanUi();
        setStatusMessage(`Scanning ${jpegs.length} selected JPEG${jpegs.length === 1 ? '' : 's'}...`);

        try {
            const result = await scanEntries(
                jpegs,
                async file => ({
                    file,
                    handle: null,
                    name: file.webkitRelativePath || file.name,
                }),
                signal
            );

            if (filesWithMpf.length > 0) {
                setStatusMessage(
                    `Scan complete. Found ${filesWithMpf.length} file${filesWithMpf.length === 1 ? '' : 's'} with MPF data across ${result.scannedCount} JPEGs.`
                );
            } else {
                setStatusMessage(`Scan complete. No MPF data found in ${result.scannedCount} JPEGs.`);
            }
        } catch (err) {
            if (err?.name === 'AbortError') {
                setStatusMessage(
                    `Scan cancelled. Found ${filesWithMpf.length} file${filesWithMpf.length === 1 ? '' : 's'} with MPF.`
                );
            } else {
                console.error('Error scanning selected files:', err);
                setStatusMessage(`Error scanning files: ${err?.message || 'Unknown error'}`, true);
            }
        } finally {
            progressContainer.hidden = true;
            setProgress(0, false);
            endOperation();
        }
    }

    function triggerDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.style.display = 'none';
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }

    async function processFiles() {
        if (isBusy || filesWithMpf.length === 0) return;

        const signal = beginOperation();
        const queue = [...filesWithMpf];
        let cleanedCount = 0;
        let errorCount = 0;
        let bytesSaved = 0;
        let cancelled = false;
        const remainingFiles = [];
        const cleanedDownloads = [];

        progressContainer.hidden = false;
        setProgress(0, false);
        setStatusMessage(`Cleaning MPF data... (0/${queue.length})`);

        try {
            for (let i = 0; i < queue.length; i++) {
                if (signal.aborted) {
                    cancelled = true;
                    remainingFiles.push(...queue.slice(i));
                    break;
                }

                const fileItem = queue[i];
                try {
                    const file = fileItem.handle ? await fileItem.handle.getFile() : fileItem.file;
                    const buffer = await file.arrayBuffer();
                    const result = cleanMPF(buffer, { returnCleaned: true });

                    if (result.error) {
                        throw new Error(`Invalid or unsupported JPEG (${result.error}).`);
                    }
                    if (!result.hasMpf || !result.data) {
                        throw new Error('File changed or no MPF data found during cleanup.');
                    }

                    const saved = Math.max(0, buffer.byteLength - result.data.byteLength);

                    if (fileItem.handle) {
                        const writable = await fileItem.handle.createWritable();
                        try {
                            await writable.write(result.data);
                            await writable.close();
                        } catch (writeErr) {
                            try {
                                await writable.abort();
                            } catch {
                                // Ignore abort error
                            }
                            throw writeErr;
                        }
                    } else {
                        cleanedDownloads.push({
                            name: fileItem.name,
                            data: new Uint8Array(result.data),
                        });
                    }

                    fileItem.badgeEl.className = 'file-badge success';
                    fileItem.badgeEl.textContent = 'Cleaned';
                    fileItem.badgeEl.title = `Removed ${formatBytes(saved)} of MPF data`;
                    cleanedCount++;
                    bytesSaved += saved;
                } catch (err) {
                    console.error('Failed to clean', fileItem.name, err);
                    fileItem.badgeEl.className = 'file-badge error';
                    fileItem.badgeEl.textContent = 'Error';
                    fileItem.badgeEl.title = err?.message || 'Failed to clean file';
                    errorCount++;
                    remainingFiles.push(fileItem);
                }

                setProgress(((i + 1) / queue.length) * 100, false);
                setStatusMessage(`Cleaning files... (${i + 1}/${queue.length} processed)`);
            }

            if (!supportsDirectoryPicker && cleanedDownloads.length > 0) {
                for (const item of cleanedDownloads) {
                    const baseName = item.name.split('/').pop() || 'cleaned.jpg';
                    triggerDownload(new Blob([item.data], { type: 'image/jpeg' }), baseName);
                }
            }
        } finally {
            filesWithMpf = remainingFiles;
            progressContainer.hidden = true;
            setProgress(0, false);
            endOperation();

            if (remainingFiles.length > 0) {
                cleanBtn.textContent = errorCount > 0 ? 'Retry Failed' : 'Clean Remaining';
            } else {
                cleanBtn.textContent = 'Clean MPF Data';
            }

            const parts = [];
            if (cancelled) {
                parts.push(
                    `Cleaning cancelled. Cleaned ${cleanedCount} of ${queue.length} file${queue.length === 1 ? '' : 's'}`
                );
            } else if (cleanedCount > 0) {
                parts.push(`Cleaned ${cleanedCount} file${cleanedCount === 1 ? '' : 's'}`);
            } else {
                parts.push('No files were cleaned');
            }

            if (bytesSaved > 0) {
                parts[0] += ` (${formatBytes(bytesSaved)} removed)`;
            }

            if (errorCount > 0) {
                parts.push(`${errorCount} failed`);
            }

            if (!supportsDirectoryPicker && cleanedDownloads.length > 0) {
                parts.push(
                    `downloaded ${cleanedDownloads.length} cleaned JPEG${cleanedDownloads.length === 1 ? '' : 's'}`
                );
            }

            setStatusMessage(`${parts.join('; ')}.`, errorCount > 0 && cleanedCount === 0);
        }
    }

    function showResumePrompt(lastHandle) {
        statusText.classList.remove('status-error');
        statusText.textContent = '';

        statusText.appendChild(document.createTextNode('Found previous folder '));
        const nameEl = document.createElement('strong');
        nameEl.textContent = lastHandle.name;
        statusText.appendChild(nameEl);
        statusText.appendChild(document.createTextNode('. '));

        const resumeBtn = document.createElement('button');
        resumeBtn.type = 'button';
        resumeBtn.id = 'resumeBtn';
        resumeBtn.className = 'inline-link-btn';
        resumeBtn.textContent = 'Click here to resume';
        resumeBtn.addEventListener('click', async () => {
            if (isBusy) return;
            try {
                const permission = await lastHandle.requestPermission({ mode: 'readwrite' });
                if (permission === 'granted') {
                    directoryHandle = lastHandle;
                    rescanBtn.hidden = false;
                    await scanDirectory(lastHandle);
                } else {
                    setStatusMessage('Permission was not granted to access the previous folder.', true);
                }
            } catch (err) {
                if (err?.name === 'NotFoundError') {
                    directoryHandle = null;
                    rescanBtn.hidden = true;
                    await clearHandle();
                    setStatusMessage(
                        'Previously selected folder could not be found. Select a folder to scan.',
                        true
                    );
                } else if (err?.name !== 'AbortError') {
                    console.error('Could not resume previous folder:', err);
                    setStatusMessage(`Could not open folder: ${err?.message || 'Unknown error'}`, true);
                }
            }
        });

        statusText.appendChild(resumeBtn);
        statusText.appendChild(document.createTextNode('.'));
    }

    cancelBtn.addEventListener('click', () => {
        if (!activeAbortController) return;
        activeAbortController.abort();
        cancelBtn.disabled = true;
        setStatusMessage('Cancelling...');
    });

    cleanBtn.addEventListener('click', () => {
        processFiles();
    });

    if (supportsDirectoryPicker) {
        selectDirBtn.addEventListener('click', async () => {
            if (isBusy) return;
            try {
                const picked = await window.showDirectoryPicker({ mode: 'readwrite' });
                directoryHandle = picked;
                rescanBtn.hidden = false;
                await saveHandle(picked);
                await scanDirectory(picked);
            } catch (err) {
                if (err?.name !== 'AbortError') {
                    setStatusMessage(`Error selecting directory: ${err?.message || 'Unknown error'}`, true);
                    console.error(err);
                }
            }
        });

        rescanBtn.addEventListener('click', async () => {
            if (isBusy || !directoryHandle) return;
            try {
                let permission = await directoryHandle.queryPermission({ mode: 'readwrite' });
                if (permission !== 'granted') {
                    permission = await directoryHandle.requestPermission({ mode: 'readwrite' });
                }
                if (permission !== 'granted') {
                    setStatusMessage('Write permission is required to rescan and clean this folder.', true);
                    return;
                }
                await scanDirectory(directoryHandle);
            } catch (err) {
                if (err?.name === 'NotFoundError') {
                    directoryHandle = null;
                    rescanBtn.hidden = true;
                    await clearHandle();
                    setStatusMessage('Selected folder no longer exists. Please select a new folder.', true);
                } else if (err?.name !== 'AbortError') {
                    setStatusMessage(`Error rescanning folder: ${err?.message || 'Unknown error'}`, true);
                    console.error(err);
                }
            }
        });

        // Attempt to restore previous folder automatically
        (async () => {
            try {
                const lastHandle = await loadHandle();
                if (!lastHandle) return;
                directoryHandle = lastHandle;
                rescanBtn.hidden = false;
                const permission = await lastHandle.queryPermission({ mode: 'readwrite' });
                if (permission === 'granted') {
                    await scanDirectory(lastHandle);
                } else {
                    showResumePrompt(lastHandle);
                }
            } catch (err) {
                console.error('Could not load previous folder:', err);
            }
        })();
    } else {
        selectDirLabel.textContent = 'Select JPEGs';
        setStatusMessage(
            'Folder access is unavailable in this browser. Select JPEG files to scan locally and download cleaned copies.'
        );

        selectDirBtn.addEventListener('click', () => {
            if (isBusy) return;
            fileInput.click();
        });

        fileInput.addEventListener('change', async () => {
            const files = Array.from(fileInput.files || []);
            fileInput.value = '';
            if (files.length > 0) {
                await scanSelectedFiles(files);
            }
        });
    }
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
} else {
    init();
}

// Register service worker for offline support
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker
            .register('./sw.js')
            .then(reg => console.log('Service Worker registered with scope:', reg.scope))
            .catch(err => console.error('Service Worker registration failed:', err));
    });
}
