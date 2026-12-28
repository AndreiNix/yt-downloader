import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn, execSync } from 'child_process';
import fs from 'fs';
import crypto from 'crypto';
import ffmpegPath from 'ffmpeg-static';
import { ZipArchive } from 'archiver';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_PLAYLIST_ITEMS = 100;
const BATCH_CONCURRENCY = 2;
const TEMP_EXPIRY_MS = 30 * 60 * 1000; // 30 minutes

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

// Terminate a child process and its descendants (e.g., yt-dlp + spawned ffmpeg)
function killProcessTree(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
}

// Remove any temp files or folders created for a job
function cleanupJobTempFiles(jobId, jobDir = null) {
  const performCleanup = () => {
    if (jobDir) {
      fs.rm(jobDir, { recursive: true, force: true }, () => {});
    }
    fs.readdir(tempDir, (err, entries) => {
      if (err) return;
      entries.forEach((entry) => {
        if (entry === jobId || entry.startsWith(`${jobId}.`)) {
          fs.rm(path.join(tempDir, entry), { recursive: true, force: true }, () => {});
        }
      });
    });
  };

  performCleanup();
  // Follow-up sweep on Windows in case killed process briefly held file locks
  if (process.platform === 'win32') {
    setTimeout(performCleanup, 600);
  }
}

// Format seconds into M:SS or H:MM:SS for live ETA display
function formatEtaSeconds(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return 'Calculating...';
  const rounded = Math.ceil(totalSeconds);
  const hrs = Math.floor(rounded / 3600);
  const mins = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

// Parse a yt-dlp progress line for percent, size, speed, and ETA
function parseYtDlpProgressLine(line) {
  const percentMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
  const sizeMatch = line.match(/of\s+~?\s*([\d.]+\s*[KMGTP]?i?B)/i);
  const speedMatch = line.match(/at\s+([\d.]+\s*[KMGTP]?i?B\/s)/i);
  const etaMatch = line.match(/ETA\s+(\d+:\d+(?::\d+)?)/);

  const result = {};
  if (percentMatch) result.percent = parseFloat(percentMatch[1]);
  if (sizeMatch) {
    result.totalSize = sizeMatch[1].replace(/\s+/g, '');
    if (percentMatch) {
      const sizeParts = result.totalSize.match(/^([\d.]+)([KMGTP]?i?B)$/i);
      if (sizeParts) {
        const downloadedVal = (parseFloat(sizeParts[1]) * result.percent) / 100;
        result.downloadedSize = `${downloadedVal.toFixed(downloadedVal >= 100 ? 0 : 1)}${sizeParts[2]}`;
      }
    }
  }
  if (speedMatch) result.speed = speedMatch[1].replace(/\s+/g, '');
  if (etaMatch) result.eta = etaMatch[1];

  return result;
}

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: '2mb' }));

// Ensure temp directory exists
const tempDir = path.join(__dirname, 'temp');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

// In-memory job status map
const jobs = new Map();

// Helper to sanitize filenames
function sanitizeFilename(name) {
  const cleaned = String(name || 'download')
    .replace(/[\\/:*?"<>|\r\n]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 100);
  return cleaned || 'download';
}

// Deduplicate filenames inside a ZIP archive
function getUniqueArchiveName(baseName, ext, usedNames) {
  const safeBase = sanitizeFilename(baseName);
  let candidate = `${safeBase}${ext}`;
  let counter = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${safeBase} (${counter})${ext}`;
    counter++;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

// Validate target URLs passed to yt-dlp (allows http(s) and ytsearch1: queries)
function isValidMediaTarget(target) {
  if (typeof target !== 'string') return false;
  const trimmed = target.trim();
  return /^https?:\/\/.+/i.test(trimmed) || /^ytsearch1:.+/i.test(trimmed);
}

// Map user-friendly quality to yt-dlp format selector
function getFormatSelector(quality) {
  switch (quality) {
    case '4k':
      return 'bestvideo[height<=2160]+bestaudio/best[height<=2160]/best';
    case '1440p':
      return 'bestvideo[height<=1440]+bestaudio/best[height<=1440]/best';
    case '1080p':
      return 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best';
    case '720p':
      return 'bestvideo[height<=720]+bestaudio/best[height<=720]/best';
    case '480p':
      return 'bestvideo[height<=480]+bestaudio/best[height<=480]/best';
    case '360p':
      return 'bestvideo[height<=360]+bestaudio/best[height<=360]/best';
    case 'mp3':
      return 'bestaudio/best';
    case 'm4a':
      return 'bestaudio[ext=m4a]/bestaudio/best';
    default:
      return 'bestvideo+bestaudio/best';
  }
}

// Extract clean error message from yt-dlp stderr
function parseYtDlpError(stderrText, fallback) {
  const lines = (stderrText || '').split('\n').map(l => l.trim()).filter(Boolean);
  const errLine = lines.slice().reverse().find(l => l.toLowerCase().startsWith('error:')) || lines[lines.length - 1];
  let cleanMsg = errLine
    ? errLine.replace(/^ERROR:\s*/i, '').replace(/^\[[^\]]+\]\s*/i, '')
    : fallback;

  if (cleanMsg.toLowerCase().includes('sign in') || cleanMsg.toLowerCase().includes('bot detection')) {
    cleanMsg = 'YouTube requested bot verification for this video. Please try again later or try a different video.';
  } else if (cleanMsg.toLowerCase().includes('requested format is not available')) {
    cleanMsg = 'The requested video format was not available. Please try selecting a different resolution (e.g. 720p or 1080p).';
  }
  return cleanMsg;
}

// Parse Spotify URL or URI
function parseSpotifyUrl(url) {
  const trimmed = (url || '').trim();
  const webMatch = trimmed.match(/open\.spotify\.com\/(?:intl-[a-z]{2}(?:-[a-z]{2})?\/)?(?:embed\/)?(playlist|album|track)\/([a-zA-Z0-9]+)/i);
  if (webMatch) {
    return { type: webMatch[1].toLowerCase(), id: webMatch[2] };
  }
  const uriMatch = trimmed.match(/^spotify:(playlist|album|track):([a-zA-Z0-9]+)$/i);
  if (uriMatch) {
    return { type: uriMatch[1].toLowerCase(), id: uriMatch[2] };
  }
  return null;
}

// Detect URLs that typically point to playlists/sets/albums
function isLikelyPlaylistUrl(url) {
  const lower = (url || '').toLowerCase();
  return (
    /[?&]list=/.test(lower) ||
    /youtube\.com\/playlist/.test(lower) ||
    /music\.youtube\.com\/playlist/.test(lower) ||
    /soundcloud\.com\/[^/]+\/sets\//.test(lower) ||
    /bandcamp\.com\/album\//.test(lower) ||
    /vimeo\.com\/(showcase|album)\//.test(lower) ||
    /dailymotion\.com\/playlist\//.test(lower) ||
    /bilibili\.com\/medialist\//.test(lower)
  );
}

// Detect YouTube watch URL that also carries a playlist parameter
function hasYouTubeWatchAndPlaylist(url) {
  try {
    const parsed = new URL(url);
    return (
      (parsed.hostname.includes('youtube.com') || parsed.hostname.includes('youtu.be')) &&
      parsed.searchParams.has('v') &&
      parsed.searchParams.has('list')
    );
  } catch {
    return false;
  }
}

// Pick highest-resolution thumbnail from an array of thumbnail objects
function pickBestThumbnail(thumbnails, fallback = '') {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return fallback;
  const sorted = [...thumbnails]
    .filter(t => t && t.url)
    .sort((a, b) => ((b.width || b.maxWidth || 0) - (a.width || a.maxWidth || 0)));
  return sorted[0]?.url || fallback;
}

// Build standard resolution list for single video info
function buildAvailableResolutions(maxHeight = 1080) {
  const allResolutions = [
    { label: '4K Ultra HD', value: '4k', minHeight: 2160, badge: '2160p' },
    { label: '1440p 2K', value: '1440p', minHeight: 1440, badge: '1440p' },
    { label: '1080p Full HD', value: '1080p', minHeight: 1080, badge: '1080p' },
    { label: '720p HD', value: '720p', minHeight: 720, badge: '720p' },
    { label: '480p SD', value: '480p', minHeight: 480, badge: '480p' },
    { label: '360p SD', value: '360p', minHeight: 360, badge: '360p' },
  ];

  return allResolutions.map(r => ({
    label: r.label,
    value: r.value,
    badge: r.badge,
    supported: maxHeight >= r.minHeight
  }));
}

// Optional: Fetch Spotify metadata via official Web API if credentials are configured
async function fetchSpotifyViaApi(type, id) {
  const clientId = process.env.SPOTIFY_CLIENT_ID;
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;

  const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`
    },
    body: 'grant_type=client_credentials'
  });

  if (!tokenRes.ok) return null;
  const { access_token: token } = await tokenRes.json();
  const authHeaders = { Authorization: `Bearer ${token}` };

  if (type === 'track') {
    const res = await fetch(`https://api.spotify.com/v1/tracks/${id}`, { headers: authHeaders });
    if (!res.ok) return null;
    const track = await res.json();
    const artists = (track.artists || []).map(a => a.name).join(', ') || 'Unknown Artist';
    const title = track.name || 'Spotify Track';
    const cover = pickBestThumbnail(track.album?.images);
    return {
      type: 'single',
      source: 'spotify',
      id: track.id,
      title,
      uploader: artists,
      thumbnail: cover,
      duration: Math.round((track.duration_ms || 0) / 1000),
      url: `ytsearch1:${artists} - ${title}`,
      originalUrl: track.external_urls?.spotify || `https://open.spotify.com/track/${id}`,
      maxHeight: 1080,
      availableResolutions: buildAvailableResolutions(1080)
    };
  }

  const endpoint = type === 'playlist'
    ? `https://api.spotify.com/v1/playlists/${id}`
    : `https://api.spotify.com/v1/albums/${id}`;
  const res = await fetch(endpoint, { headers: authHeaders });
  if (!res.ok) return null;
  const data = await res.json();

  const cover = pickBestThumbnail(data.images);
  const rawItems = data.tracks?.items || [];
  const totalInSource = data.tracks?.total || rawItems.length;
  const entries = [];

  for (let i = 0; i < rawItems.length && entries.length < MAX_PLAYLIST_ITEMS; i++) {
    const t = type === 'playlist' ? rawItems[i]?.track : rawItems[i];
    if (!t || !t.name) continue;
    const artists = (t.artists || []).map(a => a.name).join(', ') || '';
    const searchQuery = artists ? `${artists} - ${t.name}` : t.name;
    entries.push({
      id: t.id || `sp-${i}`,
      index: entries.length + 1,
      title: t.name,
      uploader: artists || data.owner?.display_name || 'Unknown Artist',
      duration: t.duration_ms ? Math.round(t.duration_ms / 1000) : null,
      thumbnail: pickBestThumbnail(t.album?.images, cover),
      url: `ytsearch1:${searchQuery}`,
      source: 'spotify'
    });
  }

  return {
    type: 'playlist',
    source: 'spotify',
    id,
    title: data.name || (type === 'album' ? 'Spotify Album' : 'Spotify Playlist'),
    uploader: type === 'playlist'
      ? (data.owner?.display_name || 'Spotify')
      : ((data.artists || []).map(a => a.name).join(', ') || 'Spotify'),
    thumbnail: cover,
    url: `https://open.spotify.com/${type}/${id}`,
    totalCount: entries.length,
    truncated: totalInSource > MAX_PLAYLIST_ITEMS,
    entries,
    hasSingleVideoFallback: false
  };
}

// Fetch Spotify playlist / album / track metadata using Spotify's public embed page (zero config)
async function fetchSpotifyInfo(originalUrl) {
  const parsed = parseSpotifyUrl(originalUrl);
  if (!parsed) {
    throw new Error('Invalid Spotify URL. Please paste a Spotify playlist, album, or track link.');
  }

  // Try official API first if configured
  try {
    const apiResult = await fetchSpotifyViaApi(parsed.type, parsed.id);
    if (apiResult) return apiResult;
  } catch (err) {
    console.warn('Spotify API fallback to embed extractor:', err.message);
  }

  const embedUrl = `https://open.spotify.com/embed/${parsed.type}/${parsed.id}`;
  const response = await fetch(embedUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  });

  if (!response.ok) {
    throw new Error('Could not load this Spotify link. Make sure the playlist or track is set to Public.');
  }

  const html = await response.text();
  const nextDataMatch = html.match(/<script\s+id="__NEXT_DATA__"\s+type="application\/json">([\s\S]*?)<\/script>/i);
  if (!nextDataMatch) {
    throw new Error('Unable to extract track list from Spotify. Ensure the link is public and valid.');
  }

  let nextData;
  try {
    nextData = JSON.parse(nextDataMatch[1]);
  } catch {
    throw new Error('Failed to parse Spotify metadata.');
  }

  const entity = nextData?.props?.pageProps?.state?.data?.entity;
  if (!entity) {
    throw new Error('Spotify playlist or track could not be found. It may be private or deleted.');
  }

  const cover = pickBestThumbnail(
    entity.coverArt?.sources || entity.visualIdentity?.image || []
  );

  // Single Spotify track
  if (parsed.type === 'track' || entity.type === 'track') {
    const title = entity.name || entity.title || 'Spotify Track';
    const artists = Array.isArray(entity.artists) && entity.artists.length > 0
      ? entity.artists.map(a => a.name).filter(Boolean).join(', ')
      : (entity.subtitle || 'Unknown Artist').replace(/\u00a0/g, ' ').trim();

    return {
      type: 'single',
      source: 'spotify',
      id: entity.id || parsed.id,
      title,
      uploader: artists,
      thumbnail: cover,
      duration: entity.duration ? Math.round(entity.duration / 1000) : null,
      url: `ytsearch1:${artists} - ${title}`,
      originalUrl,
      maxHeight: 1080,
      availableResolutions: buildAvailableResolutions(1080)
    };
  }

  // Spotify Playlist or Album
  const rawTracks = Array.isArray(entity.trackList) ? entity.trackList : [];
  if (rawTracks.length === 0) {
    throw new Error('No tracks were found in this Spotify playlist. Make sure it is public and not empty.');
  }

  const limitedTracks = rawTracks.slice(0, MAX_PLAYLIST_ITEMS);
  const entries = limitedTracks.map((t, idx) => {
    const trackTitle = (t.title || `Track ${idx + 1}`).trim();
    const trackArtist = (t.subtitle || '').replace(/\u00a0/g, ' ').trim();
    const searchQuery = trackArtist ? `${trackArtist} - ${trackTitle}` : trackTitle;
    return {
      id: t.uid || t.uri || `sp-${idx}`,
      index: idx + 1,
      title: trackTitle,
      uploader: trackArtist || entity.subtitle || 'Unknown Artist',
      duration: t.duration ? Math.round(t.duration / 1000) : null,
      thumbnail: cover,
      url: `ytsearch1:${searchQuery}`,
      source: 'spotify'
    };
  });

  return {
    type: 'playlist',
    source: 'spotify',
    id: entity.id || parsed.id,
    title: entity.name || entity.title || (parsed.type === 'album' ? 'Spotify Album' : 'Spotify Playlist'),
    uploader: (entity.subtitle || 'Spotify').replace(/\u00a0/g, ' ').trim(),
    thumbnail: cover,
    url: originalUrl,
    totalCount: entries.length,
    truncated: rawTracks.length > MAX_PLAYLIST_ITEMS,
    entries,
    hasSingleVideoFallback: false
  };
}

// Run yt-dlp and capture stdout/stderr as a Promise
function runYtDlpJson(args) {
  return new Promise((resolve, reject) => {
    const ytProcess = spawnYtDlp(args);
    let stdoutData = '';
    let stderrData = '';

    ytProcess.on('error', (err) => {
      reject(new Error(`Failed to execute yt-dlp: ${err.message}`));
    });

    ytProcess.stdout.on('data', (data) => {
      stdoutData += data.toString();
    });

    ytProcess.stderr.on('data', (data) => {
      stderrData += data.toString();
    });

    ytProcess.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(parseYtDlpError(stderrData, 'Failed to retrieve video details.')));
      }
      try {
        resolve(JSON.parse(stdoutData));
      } catch (err) {
        reject(new Error('Failed to parse metadata JSON from yt-dlp.'));
      }
    });
  });
}

// Format a single video JSON object from yt-dlp
function formatSingleVideoInfo(info, originalUrl) {
  const heights = new Set();
  if (info.formats) {
    info.formats.forEach(f => {
      if (f.height && f.height > 0) heights.add(f.height);
    });
  }

  const maxHeight = heights.size > 0 ? Math.max(...Array.from(heights)) : 720;

  return {
    type: 'single',
    source: 'yt-dlp',
    id: info.id,
    title: info.title,
    thumbnail: info.thumbnail || pickBestThumbnail(info.thumbnails),
    duration: info.duration,
    uploader: info.uploader || info.channel || 'Unknown',
    url: info.webpage_url || originalUrl,
    maxHeight,
    availableResolutions: buildAvailableResolutions(maxHeight)
  };
}

// Format a playlist JSON object from yt-dlp --flat-playlist -J
function formatYtDlpPlaylistInfo(info, originalUrl) {
  const rawEntries = Array.isArray(info.entries) ? info.entries : [];
  const extractorLower = (info.extractor || info.extractor_key || '').toLowerCase();
  const playlistCover = info.thumbnail || pickBestThumbnail(info.thumbnails);

  const entries = [];
  for (let i = 0; i < rawEntries.length && entries.length < MAX_PLAYLIST_ITEMS; i++) {
    const entry = rawEntries[i];
    if (!entry) continue;

    // Skip deleted / private placeholders
    const title = (entry.title || '').trim();
    if (
      title === '[Deleted video]' ||
      title === '[Private video]' ||
      entry.availability === 'private'
    ) {
      continue;
    }

    let entryUrl = entry.webpage_url || entry.url;
    if (entryUrl && !/^https?:\/\//i.test(entryUrl)) {
      const ieLower = (entry.ie_key || '').toLowerCase();
      if (ieLower.includes('youtube') || extractorLower.includes('youtube')) {
        entryUrl = `https://www.youtube.com/watch?v=${entry.id || entryUrl}`;
      }
    }
    if (!entryUrl || !/^https?:\/\//i.test(entryUrl)) continue;

    let thumb = entry.thumbnail || pickBestThumbnail(entry.thumbnails);
    if (!thumb && entry.id && (extractorLower.includes('youtube') || (entry.ie_key || '').toLowerCase().includes('youtube'))) {
      thumb = `https://i.ytimg.com/vi/${entry.id}/hqdefault.jpg`;
    }

    entries.push({
      id: entry.id || `item-${i}`,
      index: entries.length + 1,
      title: title || `Track ${entries.length + 1}`,
      uploader: entry.uploader || entry.channel || info.uploader || info.channel || 'Unknown',
      duration: typeof entry.duration === 'number' ? Math.round(entry.duration) : null,
      thumbnail: thumb || playlistCover,
      url: entryUrl,
      source: 'yt-dlp'
    });
  }

  return {
    type: 'playlist',
    source: 'yt-dlp',
    id: info.id || crypto.randomUUID(),
    title: info.title || 'Playlist',
    uploader: info.uploader || info.channel || info.extractor_key || 'Unknown',
    thumbnail: playlistCover || entries[0]?.thumbnail || '',
    url: info.webpage_url || originalUrl,
    totalCount: entries.length,
    truncated: rawEntries.length >= MAX_PLAYLIST_ITEMS && (info.playlist_count || 0) > MAX_PLAYLIST_ITEMS,
    entries,
    hasSingleVideoFallback: hasYouTubeWatchAndPlaylist(originalUrl)
  };
}

// Fetch video or playlist info endpoint
app.post('/api/info', async (req, res) => {
  const { url, singleOnly } = req.body || {};
  if (!url || typeof url !== 'string' || !url.trim()) {
    return res.status(400).json({ error: 'URL is required' });
  }

  const trimmedUrl = url.trim();

  // 1. Check Spotify links (playlists, albums, or single tracks)
  if (parseSpotifyUrl(trimmedUrl)) {
    try {
      const spotifyData = await fetchSpotifyInfo(trimmedUrl);
      return res.json(spotifyData);
    } catch (err) {
      console.error('Spotify info error:', err);
      return res.status(500).json({ error: err.message || 'Failed to retrieve Spotify details.' });
    }
  }

  if (!/^https?:\/\/.+/i.test(trimmedUrl)) {
    return res.status(400).json({ error: 'Please enter a valid http(s) URL or Spotify link.' });
  }

  try {
    // 2. If singleOnly requested or not obviously a playlist, decide extraction strategy
    if (singleOnly) {
      const info = await runYtDlpJson([
        '--no-check-certificates',
        '--js-runtimes', 'node',
        '-j',
        '--no-playlist',
        '--',
        trimmedUrl
      ]);
      return res.json(formatSingleVideoInfo(info, trimmedUrl));
    }

    // Use --flat-playlist -J so both playlists and single videos return a single JSON object cleanly
    const info = await runYtDlpJson([
      '--no-check-certificates',
      '--js-runtimes', 'node',
      '--flat-playlist',
      '--playlist-end', String(MAX_PLAYLIST_ITEMS),
      '-J',
      '--',
      trimmedUrl
    ]);

    if (info._type === 'playlist' && Array.isArray(info.entries)) {
      const playlistData = formatYtDlpPlaylistInfo(info, trimmedUrl);

      // If it's a 1-item wrapper from a non-playlist URL (e.g. a single IG/Twitter post), unwrap as single video
      if (playlistData.entries.length === 1 && !isLikelyPlaylistUrl(trimmedUrl)) {
        const singleEntry = info.entries[0];
        if (singleEntry && singleEntry.formats) {
          return res.json(formatSingleVideoInfo(singleEntry, trimmedUrl));
        }
        const fullSingle = await runYtDlpJson([
          '--no-check-certificates',
          '--js-runtimes', 'node',
          '-j',
          '--no-playlist',
          '--',
          playlistData.entries[0].url
        ]);
        return res.json(formatSingleVideoInfo(fullSingle, trimmedUrl));
      }

      if (playlistData.entries.length === 0) {
        return res.status(400).json({ error: 'No downloadable items were found in this playlist.' });
      }

      return res.json(playlistData);
    }

    // Single video returned directly
    if (!info.formats && !info.height) {
      // Fallback full extraction if flat-playlist omitted formats
      const fullSingle = await runYtDlpJson([
        '--no-check-certificates',
        '--js-runtimes', 'node',
        '-j',
        '--no-playlist',
        '--',
        trimmedUrl
      ]);
      return res.json(formatSingleVideoInfo(fullSingle, trimmedUrl));
    }

    return res.json(formatSingleVideoInfo(info, trimmedUrl));
  } catch (err) {
    console.error('yt-dlp info error:', err.message);
    return res.status(500).json({ error: err.message || 'Failed to retrieve video details.' });
  }
});

// Trigger single-item download endpoint
app.post('/api/download', (req, res) => {
  const { url, quality, title } = req.body || {};
  if (!url || !quality || !title) {
    return res.status(400).json({ error: 'URL, quality, and title are required' });
  }

  if (!isValidMediaTarget(url)) {
    return res.status(400).json({ error: 'Invalid download URL.' });
  }

  const jobId = crypto.randomUUID();
  const format = getFormatSelector(quality);
  const fileExt = quality === 'mp3' ? 'mp3' : (quality === 'm4a' ? 'm4a' : 'mp4');

  // Set up job tracking
  const job = {
    id: jobId,
    type: 'single',
    status: 'starting',
    progress: 0,
    speed: 'N/A',
    eta: 'Calculating...',
    totalSize: null,
    downloadedSize: null,
    startedAt: Date.now(),
    error: null,
    cancelled: false,
    _activeProcesses: new Set(),
    filename: `${sanitizeFilename(title)}.${fileExt}`,
    filePath: null
  };
  jobs.set(jobId, job);

  // Respond immediately with the jobId
  res.json({ jobId });

  // Spawn download process in background
  const ffmpegLocation = ffmpegPath || path.dirname(ffmpegPath);
  const args = [
    '--no-check-certificates',
    '--no-playlist',
    '--js-runtimes', 'node',
    '--ffmpeg-location', ffmpegLocation,
    '-f', format,
    '--newline'
  ];

  if (quality === 'mp3') {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
    args.push('-o', path.join(tempDir, `${jobId}.%(ext)s`));
  } else if (quality === 'm4a') {
    args.push('-x', '--audio-format', 'm4a', '--audio-quality', '0');
    args.push('-o', path.join(tempDir, `${jobId}.%(ext)s`));
  } else {
    args.push('--merge-output-format', 'mp4');
    args.push('-o', path.join(tempDir, `${jobId}.%(ext)s`));
  }

  args.push('--', url.trim());

  console.log(`Starting job ${jobId} with yt-dlp arguments:`, args);

  const ytProcess = spawnYtDlp(args);
  job._activeProcesses.add(ytProcess);
  let stderrBuffer = '';

  ytProcess.on('error', (err) => {
    job._activeProcesses.delete(ytProcess);
    if (job.cancelled) return;
    console.error(`Job ${jobId} yt-dlp spawn error:`, err);
    job.status = 'failed';
    job.error = `Failed to execute yt-dlp: ${err.message}`;
  });

  ytProcess.stdout.on('data', (data) => {
    if (job.cancelled) return;
    const lines = data.toString().split('\n');

    lines.forEach((line) => {
      const parsed = parseYtDlpProgressLine(line);

      if (parsed.percent !== undefined) {
        job.status = 'downloading';
        job.progress = parsed.percent;
      }
      if (parsed.speed) {
        job.speed = parsed.speed;
      }
      if (parsed.eta) {
        job.eta = parsed.eta;
      }
      if (parsed.totalSize) {
        job.totalSize = parsed.totalSize;
      }
      if (parsed.downloadedSize) {
        job.downloadedSize = parsed.downloadedSize;
      }

      if (line.includes('[Merger]') || line.includes('[ffmpeg]') || line.includes('[ExtractAudio]')) {
        job.status = 'converting';
        job.progress = 95;
        job.eta = 'Finishing...';
      }
    });
  });

  ytProcess.stderr.on('data', (data) => {
    if (job.cancelled) return;
    const text = data.toString();
    stderrBuffer += text;
    console.error(`Job ${jobId} stderr:`, text);
  });

  ytProcess.on('close', (code) => {
    job._activeProcesses.delete(ytProcess);
    if (job.cancelled) {
      cleanupJobTempFiles(jobId);
      return;
    }

    if (code !== 0) {
      job.status = 'failed';
      job.error = parseYtDlpError(stderrBuffer, `Download failed with exit code ${code}.`);
      console.error(`Job ${jobId} finished with error: ${job.error} (Exit code ${code})`);
      return;
    }

    const expectedPath = path.join(tempDir, `${jobId}.${fileExt}`);
    if (fs.existsSync(expectedPath)) {
      job.status = 'completed';
      job.progress = 100;
      job.eta = '0:00';
      job.filePath = expectedPath;
      console.log(`Job ${jobId} completed. File path: ${expectedPath}`);
    } else {
      const files = fs.readdirSync(tempDir);
      const foundFile = files.find(f => f.startsWith(`${jobId}.`) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
      if (foundFile) {
        job.status = 'completed';
        job.progress = 100;
        job.eta = '0:00';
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

// Recalculate aggregate playlist progress (0-92% downloading, 92-100% zipping) and ETA
function updatePlaylistJobProgress(job) {
  if (!job.items || job.items.length === 0) return;
  const totalProgress = job.items.reduce((acc, item) => {
    if (item.status === 'completed' || item.status === 'failed') return acc + 100;
    return acc + (item.progress || 0);
  }, 0);
  const avg = totalProgress / job.items.length;
  job.progress = Math.min(92, Math.round(avg * 0.92));

  // Estimate remaining time for multi-track playlists based on real elapsed pace
  if (job.totalItems > 1 && avg >= 3 && job.startedAt) {
    const elapsedSec = (Date.now() - job.startedAt) / 1000;
    const remainingSec = (elapsedSec * (100 - avg)) / avg;
    job.eta = formatEtaSeconds(remainingSec);
  }
}

// Download a single track within a playlist batch job
function downloadPlaylistItem(job, itemIndex, targetUrl, quality, jobDir) {
  return new Promise((resolve) => {
    const itemState = job.items[itemIndex];
    if (job.cancelled) {
      return resolve(null);
    }

    const format = getFormatSelector(quality);
    const fileExt = quality === 'mp3' ? 'mp3' : (quality === 'm4a' ? 'm4a' : 'mp4');
    const ffmpegLocation = ffmpegPath || path.dirname(ffmpegPath);
    const trackPrefix = `track_${String(itemIndex + 1).padStart(3, '0')}`;

    const args = [
      '--no-check-certificates',
      '--no-playlist',
      '--js-runtimes', 'node',
      '--ffmpeg-location', ffmpegLocation,
      '-f', format,
      '--newline'
    ];

    if (quality === 'mp3') {
      args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0', '--embed-metadata');
    } else if (quality === 'm4a') {
      args.push('-x', '--audio-format', 'm4a', '--audio-quality', '0', '--embed-metadata');
    } else {
      args.push('--merge-output-format', 'mp4');
    }

    args.push('-o', path.join(jobDir, `${trackPrefix}.%(ext)s`));
    args.push('--', targetUrl.trim());

    itemState.status = 'downloading';
    itemState.progress = 2;
    job.currentTrack = itemState.title;
    updatePlaylistJobProgress(job);

    const ytProcess = spawnYtDlp(args);
    job._activeProcesses.add(ytProcess);

    let stderrBuffer = '';

    ytProcess.on('error', (err) => {
      job._activeProcesses.delete(ytProcess);
      itemState.status = 'failed';
      itemState.error = err.message;
      job.failedItems++;
      updatePlaylistJobProgress(job);
      resolve(null);
    });

    ytProcess.stdout.on('data', (data) => {
      if (job.cancelled) return;
      const lines = data.toString().split('\n');
      lines.forEach((line) => {
        const parsed = parseYtDlpProgressLine(line);
        if (parsed.percent !== undefined) {
          itemState.status = 'downloading';
          itemState.progress = Math.min(94, parsed.percent);
          updatePlaylistJobProgress(job);
        }
        if (parsed.speed) {
          job.speed = parsed.speed;
        }
        if (parsed.eta && job.totalItems === 1) {
          job.eta = parsed.eta;
        }
        if (line.includes('[Merger]') || line.includes('[ffmpeg]') || line.includes('[ExtractAudio]')) {
          itemState.status = 'converting';
          itemState.progress = 95;
          updatePlaylistJobProgress(job);
        }
      });
    });

    ytProcess.stderr.on('data', (data) => {
      stderrBuffer += data.toString();
    });

    ytProcess.on('close', (code) => {
      job._activeProcesses.delete(ytProcess);

      if (job.cancelled) {
        return resolve(null);
      }

      if (code !== 0) {
        itemState.status = 'failed';
        itemState.error = parseYtDlpError(stderrBuffer, `Failed (exit ${code})`);
        job.failedItems++;
        updatePlaylistJobProgress(job);
        return resolve(null);
      }

      // Locate resulting file in jobDir
      const expectedPath = path.join(jobDir, `${trackPrefix}.${fileExt}`);
      let finalPath = null;
      if (fs.existsSync(expectedPath)) {
        finalPath = expectedPath;
      } else if (fs.existsSync(jobDir)) {
        const files = fs.readdirSync(jobDir);
        const found = files.find(
          f => f.startsWith(`${trackPrefix}.`) && !f.endsWith('.part') && !f.endsWith('.ytdl') && !f.endsWith('.temp')
        );
        if (found) {
          finalPath = path.join(jobDir, found);
        }
      }

      if (!finalPath) {
        itemState.status = 'failed';
        itemState.error = 'Output file not found.';
        job.failedItems++;
        updatePlaylistJobProgress(job);
        return resolve(null);
      }

      itemState.status = 'completed';
      itemState.progress = 100;
      job.completedItems++;
      updatePlaylistJobProgress(job);

      const paddedNum = String(itemIndex + 1).padStart(String(job.totalItems).length >= 2 ? String(job.totalItems).length : 2, '0');
      const displayBase = itemState.uploader && !itemState.title.toLowerCase().includes(itemState.uploader.toLowerCase())
        ? `${paddedNum} - ${itemState.uploader} - ${itemState.title}`
        : `${paddedNum} - ${itemState.title}`;

      resolve({
        filePath: finalPath,
        ext: path.extname(finalPath),
        displayBase
      });
    });
  });
}

// Create a ZIP archive from downloaded playlist files
function createZipArchive(files, zipPath) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    // Media files (MP3/M4A/MP4) are already compressed, so store mode is near-instant
    const archive = new ZipArchive({ store: true });

    output.on('close', () => resolve(zipPath));
    output.on('error', reject);
    archive.on('error', reject);

    archive.pipe(output);

    const usedNames = new Set();
    files.forEach((f) => {
      const archiveName = getUniqueArchiveName(f.displayBase, f.ext, usedNames);
      archive.file(f.filePath, { name: archiveName });
    });

    archive.finalize();
  });
}

// Trigger batch playlist download (outputs a single ZIP archive)
app.post('/api/download-playlist', (req, res) => {
  const { playlistTitle, quality, items } = req.body || {};

  if (!quality || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Quality and at least one track are required.' });
  }

  if (items.length > MAX_PLAYLIST_ITEMS) {
    return res.status(400).json({ error: `Maximum ${MAX_PLAYLIST_ITEMS} tracks can be downloaded per playlist batch.` });
  }

  const sanitizedItems = items.filter(item => item && isValidMediaTarget(item.url));
  if (sanitizedItems.length === 0) {
    return res.status(400).json({ error: 'No valid track URLs provided.' });
  }

  const jobId = crypto.randomUUID();
  const jobDir = path.join(tempDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  const job = {
    id: jobId,
    type: 'playlist',
    status: 'downloading',
    progress: 0,
    totalItems: sanitizedItems.length,
    completedItems: 0,
    failedItems: 0,
    currentTrack: sanitizedItems[0].title || '',
    speed: 'N/A',
    eta: 'Calculating...',
    startedAt: Date.now(),
    filename: `${sanitizeFilename(playlistTitle || 'Playlist')}.zip`,
    filePath: null,
    jobDir,
    error: null,
    cancelled: false,
    _activeProcesses: new Set(),
    items: sanitizedItems.map((item, idx) => ({
      index: idx + 1,
      id: item.id || String(idx),
      title: item.title || `Track ${idx + 1}`,
      uploader: item.uploader || '',
      status: 'queued',
      progress: 0,
      error: null
    }))
  };

  jobs.set(jobId, job);
  res.json({ jobId });

  // Execute batch download asynchronously with concurrency limit
  (async () => {
    const downloadedFiles = [];
    let nextIndex = 0;

    async function worker() {
      while (nextIndex < sanitizedItems.length && !job.cancelled) {
        const currentIdx = nextIndex++;
        const item = sanitizedItems[currentIdx];
        const result = await downloadPlaylistItem(job, currentIdx, item.url, quality, jobDir);
        if (result) {
          downloadedFiles[currentIdx] = result;
        }
      }
    }

    const workerCount = Math.min(BATCH_CONCURRENCY, sanitizedItems.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    // Clean up if user cancelled
    if (job.cancelled) {
      fs.rm(jobDir, { recursive: true, force: true }, () => {});
      job.status = 'cancelled';
      return;
    }

    const successfulFiles = downloadedFiles.filter(Boolean);
    if (successfulFiles.length === 0) {
      fs.rm(jobDir, { recursive: true, force: true }, () => {});
      job.status = 'failed';
      job.error = 'None of the selected tracks could be downloaded. Please try again or pick different tracks.';
      return;
    }

    try {
      job.status = 'zipping';
      job.progress = 95;
      job.speed = 'Packaging';
      job.eta = 'Almost done';
      job.currentTrack = `Packaging ${successfulFiles.length} file${successfulFiles.length === 1 ? '' : 's'} into ZIP...`;

      const zipPath = path.join(tempDir, `${jobId}.zip`);
      await createZipArchive(successfulFiles, zipPath);

      // Clean up temporary individual track directory now that ZIP is ready
      fs.rm(jobDir, { recursive: true, force: true }, (rmErr) => {
        if (rmErr) console.error(`Failed to remove temp job dir ${jobDir}:`, rmErr);
      });

      job.filePath = zipPath;
      job.status = 'completed';
      job.progress = 100;
      job.eta = '0:00';
      console.log(`Playlist job ${jobId} completed: ${successfulFiles.length}/${sanitizedItems.length} tracks zipped to ${zipPath}`);
    } catch (zipErr) {
      console.error(`Playlist job ${jobId} ZIP error:`, zipErr);
      fs.rm(jobDir, { recursive: true, force: true }, () => {});
      job.status = 'failed';
      job.error = `Failed to package ZIP archive: ${zipErr.message}`;
    }
  })();
});

// Cancel any in-progress download (single video/audio or playlist batch)
app.post('/api/cancel/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found' });
  }

  job.cancelled = true;
  job.status = 'cancelled';

  if (job._activeProcesses) {
    job._activeProcesses.forEach((proc) => {
      killProcessTree(proc);
    });
    job._activeProcesses.clear();
  }

  cleanupJobTempFiles(jobId, job.jobDir);

  console.log(`Job ${jobId} cancelled by user.`);
  res.json({ ok: true });
});

// Serialize job safely for SSE (strip internal process handles and server file paths)
function serializeJob(job) {
  const elapsedSeconds = job.startedAt
    ? Math.max(0, Math.floor((Date.now() - job.startedAt) / 1000))
    : 0;

  if (job.type === 'playlist') {
    return {
      id: job.id,
      type: 'playlist',
      status: job.status,
      progress: job.progress,
      totalItems: job.totalItems,
      completedItems: job.completedItems,
      failedItems: job.failedItems,
      currentTrack: job.currentTrack,
      speed: job.speed,
      eta: job.eta,
      startedAt: job.startedAt,
      elapsedSeconds,
      filename: job.filename,
      error: job.error,
      items: job.items
    };
  }
  return {
    id: job.id,
    type: 'single',
    status: job.status,
    progress: job.progress,
    speed: job.speed,
    eta: job.eta,
    totalSize: job.totalSize,
    downloadedSize: job.downloadedSize,
    startedAt: job.startedAt,
    elapsedSeconds,
    filename: job.filename,
    error: job.error
  };
}

// SSE progress stream (works for both single & playlist jobs)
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

    res.write(`data: ${JSON.stringify(serializeJob(job))}\n\n`);

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      clearInterval(interval);
      res.end();
    }
  };

  sendProgress();
  const interval = setInterval(sendProgress, 250);

  req.on('close', () => {
    clearInterval(interval);
  });
});

// File download endpoint (serves single file or playlist ZIP)
app.get('/api/download/:jobId/:filename?', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job || job.status !== 'completed' || !job.filePath || !fs.existsSync(job.filePath)) {
    return res.status(404).json({ error: 'File not found or download not finished' });
  }

  const utf8Filename = encodeURIComponent(job.filename);
  const asciiFilename = job.filename.replace(/[^\x20-\x7E]/g, '_');

  res.setHeader('Content-Type', job.filename.endsWith('.zip') ? 'application/zip' : 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${asciiFilename}"; filename*=UTF-8''${utf8Filename}`);

  res.sendFile(job.filePath, (err) => {
    if (err) {
      console.error(`Failed to send file for job ${jobId}:`, err);
    } else {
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

// Cleanup daemon for stray temp files & directories (older than 30 mins, skipping active jobs)
setInterval(() => {
  const now = Date.now();

  fs.readdir(tempDir, (err, entries) => {
    if (err) return console.error('Cleanup daemon error reading temp folder:', err);

    entries.forEach((entry) => {
      const entryPath = path.join(tempDir, entry);
      const jobId = path.basename(entry, path.extname(entry));
      const activeJob = jobs.get(jobId);

      // Never delete files belonging to an in-progress job
      if (activeJob && ['starting', 'downloading', 'converting', 'zipping'].includes(activeJob.status)) {
        return;
      }

      fs.stat(entryPath, (statErr, stats) => {
        if (statErr) return;

        if (now - stats.mtimeMs > TEMP_EXPIRY_MS) {
          fs.rm(entryPath, { recursive: true, force: true }, (rmErr) => {
            if (!rmErr) console.log(`Daemon deleted expired temp item: ${entry}`);
          });
          if (jobs.has(jobId)) {
            jobs.delete(jobId);
          }
        }
      });
    });
  });
}, 5 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
