**CONTENTS**

1. [Introduction](#objectionlol-recorder)
2. [Installation](#installation)
   1. [Windows](#windows)
   2. [Linux](#linux)
3. [Usage](#usage)
4. [How it records](#how-it-records)
5. [Development](#development)
6. [Contributing](#contributing)
7. [License](#license)
8. [Acknowledgements](#acknowledgments)

# Objection.lol Recorder

A desktop application for recording videos from [objection.lol](https://objection.lol). This tool allows you to create recordings of your scene projects.

![Objection.lol Recorder Screenshot](assets/screenshot.png)

## Features

- Adjustable volume settings for master, music, sound effects, and blips
- Customizable framerates (up to 60 FPS)
- Append additional seconds to the end of recordings
- No lag, dropped frames or out-of-sync sound, however busy your computer is
- Records in the background: nothing appears on screen, and other sounds on your computer are never recorded

## Installation

### Windows

1. Download the latest release from the [Releases](https://github.com/objection-lol/objection-lol-recorder/releases) page
2. Extract the ZIP file
3. Run the installer, it will automatically install the recorder and add a shortcut to your desktop.

FFmpeg is bundled with the app, and no audio driver is needed.

### Linux

The program is provided as an AppImage, with FFmpeg bundled.

**If you have a Distribution with AppArmor (such as Linux Mint or Ubuntu)**, then you need to launch the recorder with --no-sandbox arguments.
[You can create a .desktop file for convenience](https://wiki.archlinux.org/title/Desktop_entries#File_example)

## Usage

1. Enter an Objection ID (either the full URL like `https://objection.lol/objection/1` or just the ID number)
2. Adjust FPS settings as desired
3. Set any additional seconds to append to the recording
4. Click "Record" and choose where to save the output file
5. Wait for the recording to complete; the bar shows how much of the scene has been recorded. You can keep using your computer meanwhile
6. You can cancel the recording by clicking "Stop" (nothing is saved)

The first recording downloads the renderer (headless Chrome, about 100 MB; 230 MB once unpacked) into the app's data folder. Later recordings reuse it.

## Settings

Access the settings menu to configure:

- Volume levels

## How it records

The recorder renders the scene in headless Chrome ([chrome-headless-shell](https://developer.chrome.com/blog/chrome-headless-shell)) frame by frame on a virtual clock: for each video frame it advances the page's time by exactly one frame (1/30 s at 30 FPS), takes that frame's picture and passes it to FFmpeg. A slow or busy computer only makes the recording take longer; the video itself is unaffected. On a typical PC a scene records faster than it plays.

The sounds the scene plays are logged on the same clock and mixed afterwards from the original sound files, so they line up with the picture exactly.

This is the same method objection.lol's own MP4 export uses. The code is in `src/capture/`.

## Development

### Prerequisites

- Node.js and npm

### Setup Development Environment

```bash
# Clone the repository
git clone https://github.com/objection-lol/objection-lol-recorder.git

# Navigate to project directory
cd objection-lol-recorder

# Install dependencies
npm install

# Start development mode
npm run dev
```

To record a scene from the command line with the same code (handy for testing), without the app:

```bash
node scripts/record.mjs <objection id> <output.mp4> [fps] [append seconds]
```

### Building

```bash
# Package the application
npm run package
```

## Platform Support

- Windows: Fully supported
- Linux: Fully supported
- MacOS: Currently unsupported (no build is published), but contributions to add support are welcome.

## Contributing

Contributions are welcome! Here are some ways you can contribute:

1. Implement macOS or improve Linux support
2. Add new features or improve existing ones
3. Fix bugs
4. Improve documentation

Please follow these steps to contribute:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

This project is licensed under the MIT License

## Acknowledgments

- [FFmpeg](https://ffmpeg.org/) for video processing capabilities
- [Electron](https://www.electronjs.org/) for the application framework
- [Puppeteer](https://pptr.dev/) and [Chrome for Testing](https://developer.chrome.com/blog/chrome-for-testing) for headless rendering
