import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn, execSync } from 'child_process';
import fs from 'fs';
import crypto from 'crypto';
import ffmpegPath from 'ffmpeg-static';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure Python and Python Scripts directories are in PATH if on Windows
if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
  const pythonBase = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
  if (fs.existsSync(pythonBase)) {
    try {
      const dirs = fs.readdirSync(pythonBase);
      dirs.forEach((d) => {
        const pPath = path.join(pythonBase, d);
        const sPath = path.join(pPath, 'Scripts');
        if (fs.existsSync(sPath) && !process.env.PATH.includes(sPath)) {
          process.env.PATH = `${sPath};${pPath};${process.env.PATH}`;
        }
      });
    } catch {}
  }
}

// Cached yt-dlp resolution
let resolvedYtDlp = null;

function getYtDlpInvocation() {
  if (resolvedYtDlp) return resolvedYtDlp;

  // 1. Check Python installation Scripts on Windows
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const pythonBase = path.join(process.env.LOCALAPPDATA, 'Programs', 'Python');
    if (fs.existsSync(pythonBase)) {
      try {
        const dirs = fs.readdirSync(pythonBase);
        for (const d of dirs) {
          const candidate = path.join(pythonBase, d, 'Scripts', 'yt-dlp.exe');
          if (fs.existsSync(candidate)) {
            resolvedYtDlp = { command: candidate, baseArgs: [] };
            return resolvedYtDlp;
          }
        }
      } catch {}
    }
  }

  // 2. Check if yt-dlp is directly executable
  try {
    execSync('yt-dlp --version', { stdio: 'ignore' });
    resolvedYtDlp = { command: 'yt-dlp', baseArgs: [] };
    return resolvedYtDlp;
  } catch {}

  // 3. Check py -m yt_dlp
  try {
    execSync('py -m yt_dlp --version', { stdio: 'ignore' });
    resolvedYtDlp = { command: 'py', baseArgs: ['-m', 'yt_dlp'] };
    return resolvedYtDlp;
  } catch {}

  // 4. Check python -m yt_dlp
  try {
    execSync('python -m yt_dlp --version', { stdio: 'ignore' });
    resolvedYtDlp = { command: 'python', baseArgs: ['-m', 'yt_dlp'] };
    return resolvedYtDlp;
  } catch {}

  // Fallback
  return { command: 'yt-dlp', baseArgs: [] };
}

function spawnYtDlp(args) {
  const { command, baseArgs } = getYtDlpInvocation();
  return spawn(command, [...baseArgs, ...args], {
    windowsHide: true
  });
}

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

// Ensure temp directory exists
const tempDir = path.join(__dirname, 'temp');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

// In-memory job status map
const jobs = new Map();

// Helper to sanitize filenames
function sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').substring(0, 100);
}

// Map user-friendly quality to yt-dlp format selector
function getFormatSelector(quality) {
  switch (quality) {
    case '4k':
      return 'bestvideo[height<=2160][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=2160]+bestaudio/best[height<=2160]/best';
    case '1440p':
      return 'bestvideo[height<=1440][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1440]+bestaudio/best[height<=1440]/best';
    case '1080p':
      return 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best';
    case '720p':
      return 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best';
    case '480p':
      return 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/best[height<=480]/best';
    case '360p':
      return 'bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=360]+bestaudio/best[height<=360]/best';
    case 'mp3':
    case 'm4a':
      return 'bestaudio';
    default:
      return 'bestvideo+bestaudio/best';
  }
}

// Fetch video info endpoint
app.post('/api/info', (req, res) => {
  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  // Spawn yt-dlp to get JSON dump — works with any yt-dlp supported platform
  const ytProcess = spawnYtDlp([
    '--no-check-certificates',
    '-j',
    '--no-playlist',
    url
  ]);

  let stdoutData = '';
  let stderrData = '';

  ytProcess.on('error', (err) => {
    console.error('yt-dlp info spawn error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: `Failed to execute yt-dlp: ${err.message}` });
    }
  });

  ytProcess.stdout.on('data', (data) => {
    stdoutData += data.toString();
  });

  ytProcess.stderr.on('data', (data) => {
    stderrData += data.toString();
  });

  ytProcess.on('close', (code) => {
    if (res.headersSent) return;
    if (code !== 0) {
      console.error(`yt-dlp info failed with code ${code}. Error: ${stderrData}`);
      return res.status(500).json({ error: 'Failed to retrieve video details. Make sure the URL is valid and the platform is supported.' });
    }

    try {
      const info = JSON.parse(stdoutData);
      
      // Collect all available heights from format list
      const heights = new Set();
      if (info.formats) {
        info.formats.forEach(f => {
          if (f.height && f.height > 0) heights.add(f.height);
        });
      }

      const maxHeight = heights.size > 0 ? Math.max(...Array.from(heights)) : 720;

      // Build resolution list up to 4K based on what the source actually has
      const allResolutions = [
        { label: '4K Ultra HD', value: '4k',    minHeight: 2160, badge: '2160p' },
        { label: '1440p 2K',   value: '1440p',  minHeight: 1440, badge: '1440p' },
        { label: '1080p Full HD', value: '1080p', minHeight: 1080, badge: '1080p' },
        { label: '720p HD',    value: '720p',   minHeight: 720,  badge: '720p'  },
        { label: '480p SD',    value: '480p',   minHeight: 480,  badge: '480p'  },
        { label: '360p SD',    value: '360p',   minHeight: 360,  badge: '360p'  },
      ];

      const availableResolutions = allResolutions.map(r => ({
        label: r.label,
        value: r.value,
        badge: r.badge,
        supported: maxHeight >= r.minHeight
      }));

      // Format metadata
      const responseData = {
        id: info.id,
        title: info.title,
        thumbnail: info.thumbnail,
        duration: info.duration, // in seconds
        uploader: info.uploader || info.channel || 'Unknown',
        url: info.webpage_url || url,
        maxHeight,
        availableResolutions
      };

      res.json(responseData);
    } catch (err) {
      console.error('Failed to parse metadata JSON:', err);
      res.status(500).json({ error: 'Failed to parse video details.' });
    }
  });
});

// Trigger download endpoint
app.post('/api/download', (req, res) => {
  const { url, quality, title } = req.body;
  if (!url || !quality || !title) {
    return res.status(400).json({ error: 'URL, quality, and title are required' });
  }

  const jobId = crypto.randomUUID();
  const format = getFormatSelector(quality);
  const isAudioOnly = quality === 'mp3' || quality === 'm4a';
  const fileExt = quality === 'mp3' ? 'mp3' : (quality === 'm4a' ? 'm4a' : 'mp4');
  
  // Set up job tracking
  jobs.set(jobId, {
    id: jobId,
    status: 'starting',
    progress: 0,
    speed: 'N/A',
    eta: 'N/A',
    error: null,
    filename: `${sanitizeFilename(title)}.${fileExt}`,
    filePath: null
  });

  // Respond immediately with the jobId
  res.json({ jobId });

  // Spawn download process in background
  const ffmpegDir = path.dirname(ffmpegPath);
  const args = [
    '--no-check-certificates',
    '--no-playlist',
    '--ffmpeg-location', ffmpegDir,
    '-f', format,
    '--newline',
    url
  ];

  if (quality === 'mp3') {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
    // Output template for postprocessed MP3
    args.push('-o', path.join(tempDir, `${jobId}.%(ext)s`));
  } else if (quality === 'm4a') {
    args.push('-o', path.join(tempDir, `${jobId}.%(ext)s`));
  } else {
    // For video, we merge into mp4
    args.push('--merge-output-format', 'mp4');
    args.push('-o', path.join(tempDir, `${jobId}.%(ext)s`));
  }

  console.log(`Starting job ${jobId} with yt-dlp arguments:`, args);

  const ytProcess = spawnYtDlp(args);

  ytProcess.on('error', (err) => {
    console.error(`Job ${jobId} yt-dlp spawn error:`, err);
    const job = jobs.get(jobId);
    if (job) {
      job.status = 'failed';
      job.error = `Failed to execute yt-dlp: ${err.message}`;
    }
  });

  ytProcess.stdout.on('data', (data) => {
    const lines = data.toString().split('\n');
    const job = jobs.get(jobId);
    if (!job) return;

    lines.forEach((line) => {
      // Parse progress: [download]  12.5% of  20.00MiB at  2.50MiB/s ETA 00:05
      const percentMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
      const speedMatch = line.match(/at\s+(\d+(?:\.\d+)?\w+\/s|Unknown\s+speed)/);
      const etaMatch = line.match(/ETA\s+(\d+:\d+)/);

      if (percentMatch) {
        job.status = 'downloading';
        job.progress = parseFloat(percentMatch[1]);
      }
      if (speedMatch) {
        job.speed = speedMatch[1];
      }
      if (etaMatch) {
        job.eta = etaMatch[1];
      }

      // Check if it has moved to post-processing / ffmpeg merge stage
      if (line.includes('[Merger]') || line.includes('[ffmpeg]') || line.includes('[ExtractAudio]')) {
        job.status = 'converting';
        job.progress = 95;
      }
    });
  });

  ytProcess.stderr.on('data', (data) => {
    console.error(`Job ${jobId} stderr:`, data.toString());
  });

  ytProcess.on('close', (code) => {
    const job = jobs.get(jobId);
    if (!job) return;

    if (code !== 0) {
      job.status = 'failed';
      job.error = `Download failed with exit code ${code}.`;
      console.error(`Job ${jobId} finished with error. Code: ${code}`);
      return;
    }

    // Verify final file
    const expectedPath = path.join(tempDir, `${jobId}.${fileExt}`);
    if (fs.existsSync(expectedPath)) {
      job.status = 'completed';
      job.progress = 100;
      job.filePath = expectedPath;
      console.log(`Job ${jobId} completed. File path: ${expectedPath}`);
    } else {
      // Sometimes yt-dlp saves with a different extension if it failed merging
      // Let's inspect the temp folder for any file starting with the jobId
      const files = fs.readdirSync(tempDir);
      const foundFile = files.find(f => f.startsWith(jobId));
      if (foundFile) {
        job.status = 'completed';
        job.progress = 100;
        job.filePath = path.join(tempDir, foundFile);
        job.filename = `${sanitizeFilename(title)}${path.extname(foundFile)}`;
        console.log(`Job ${jobId} completed (fallback extension). File path: ${job.filePath}`);
      } else {
        job.status = 'failed';
        job.error = 'Merged output file was not found on the server.';
        console.error(`Job ${jobId} output file was not found.`);
      }
    }
  });
});

// SSE progress stream
app.get('/api/progress/:jobId', (req, res) => {
  const { jobId } = req.params;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendProgress = () => {
    const job = jobs.get(jobId);
    if (!job) {
      res.write(`data: ${JSON.stringify({ status: 'not_found' })}\n\n`);
      clearInterval(interval);
      res.end();
      return;
    }

    res.write(`data: ${JSON.stringify(job)}\n\n`);

    if (job.status === 'completed' || job.status === 'failed') {
      clearInterval(interval);
      res.end();
    }
  };

  // Send status immediately, then every 500ms
  sendProgress();
  const interval = setInterval(sendProgress, 500);

  req.on('close', () => {
    clearInterval(interval);
  });
});

// File download endpoint
app.get('/api/download/:jobId/:filename?', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job || job.status !== 'completed' || !job.filePath) {
    return res.status(404).json({ error: 'File not found or download not finished' });
  }

  const utf8Filename = encodeURIComponent(job.filename);
  const asciiFilename = job.filename.replace(/[^\x20-\x7E]/g, '_');

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${asciiFilename}"; filename*=UTF-8''${utf8Filename}`);

  res.sendFile(job.filePath, (err) => {
    if (err) {
      console.error(`Failed to send file for job ${jobId}:`, err);
    } else {
      // Delete file immediately after download completes to free space
      fs.unlink(job.filePath, (unlinkErr) => {
        if (unlinkErr) console.error(`Failed to delete temp file ${job.filePath}:`, unlinkErr);
      });
      jobs.delete(jobId);
      console.log(`Cleaned up temp file and job state for completed job ${jobId}`);
    }
  });
});

// Serve frontend build files in production
app.use(express.static(path.join(__dirname, 'dist')));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// Cleanup daemon for stray temp files (older than 15 mins)
setInterval(() => {
  const now = Date.now();
  const timeoutMs = 15 * 60 * 1000;

  fs.readdir(tempDir, (err, files) => {
    if (err) return console.error('Cleanup daemon error reading temp folder:', err);

    files.forEach((file) => {
      const filePath = path.join(tempDir, file);
      fs.stat(filePath, (statErr, stats) => {
        if (statErr) return;

        if (now - stats.mtimeMs > timeoutMs) {
          fs.unlink(filePath, (unlinkErr) => {
            if (!unlinkErr) console.log(`Daemon deleted expired temp file: ${file}`);
          });

          // Also clean from jobs map if present
          const jobId = path.basename(file, path.extname(file));
          if (jobs.has(jobId)) {
            jobs.delete(jobId);
          }
        }
      });
    });
  });
}, 5 * 60 * 1000); // scan every 5 minutes

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
