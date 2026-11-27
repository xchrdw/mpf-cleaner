# MPF Data Cleaner

A fast, fully local, in-browser tool to detect and safely remove Multi-Picture Format (`APP2 MPF`) headers and trailers from JPEG files without any quality loss.

## The Problem
Sometimes JPEGs created by certain cameras (or exported from certain software) include Multi-Picture Format data. When uploading these specific files to platforms like Google Photos, it can trigger severe, unintended compression issues.

## The Solution
This tool scans your chosen folder or JPEG files directly in your browser, finds any JPEG files containing `APP2 MPF` metadata, and strips out only the MPF header segment and trailing secondary image data while leaving the primary JPEG scans and EXIF/ICC metadata intact without re-encoding. Non-MPF files (such as Motion Photos without `APP2 MPF`) are left untouched.

## Features
- **100% Local Processing:** Files never leave your device.
- **Two Modes:**
  - **Direct Folder Mode** (desktop Chrome, Edge, Opera): Uses the File System Access API to recursively scan folders and overwrite cleaned JPEGs in place, with rescan, cancel, and session-resume support.
  - **File Picker Fallback Mode** (Firefox, Safari, mobile browsers): Lets you select multiple JPEG files and downloads cleaned copies directly.
- **Offline Capable PWA:** Works completely offline with no external network requests or build steps.
- **Fast & Safe:** Header-only scanning avoids reading full multi-MB images during discovery, and cleaning aborts safely without touching files if JPEG marker validation fails.

## Usage
1. Serve or open the app in a modern browser.
2. In desktop Chrome, Edge, or Opera, click **Select Folder** and choose the directory containing your JPEG/JPG files (or click **Select JPEGs** in other browsers).
3. Review the detected MPF files (warnings highlight files that also carry HDR gain map or Motion Photo XMP tags).
4. Click **Clean MPF Data** to clean them in place (or download the cleaned copies in fallback mode).

## Development & Tests
This is a plain HTML/JS/CSS app using native ES modules with no build step.

Run the local server:
```bash
npx serve .
# or
python3 -m http.server
```

Run the unit tests (Node 20+):
```bash
npm test
# or
node --test
```
