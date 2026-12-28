import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  Play,
  Download,
  Video,
  Music,
  Link,
  AlertTriangle,
  Clipboard,
  Check,
  RefreshCw,
  FileDown,
  ListMusic,
  Archive,
  X,
  Search,
  CheckSquare,
  Square,
  CheckCircle2,
  XCircle,
  Clock
} from 'lucide-react';

const PLAYLIST_AUDIO_OPTIONS = [
  { value: 'mp3', label: 'MP3', desc: '320kbps Audio' },
  { value: 'm4a', label: 'M4A', desc: 'AAC Audio' }
];

const PLAYLIST_VIDEO_OPTIONS = [
  { value: '1080p', label: '1080p', desc: 'Full HD MP4' },
  { value: '720p', label: '720p', desc: 'HD MP4' },
  { value: '480p', label: '480p', desc: 'SD MP4' },
  { value: '360p', label: '360p', desc: 'Compact MP4' }
];

export default function App() {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [mediaInfo, setMediaInfo] = useState(null);
  const [activeTab, setActiveTab] = useState('video'); // 'video' | 'audio'
  const [copied, setCopied] = useState(false);

  // Playlist selection states
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [playlistQuality, setPlaylistQuality] = useState('mp3');
  const [trackFilter, setTrackFilter] = useState('');

  // Active download job state (single or playlist)
  const [activeJob, setActiveJob] = useState(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const eventSourceRef = useRef(null);
  const cancelRequestedRef = useRef(false);
  const downloadStartTimeRef = useRef(null);

  // Clean up SSE connection on unmount
  useEffect(() => {
    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
      }
    };
  }, []);

  const isBusy = Boolean(
    activeJob && !['completed', 'failed', 'cancelled'].includes(activeJob.status)
  );

  // Live 1-second ticking elapsed timer while downloading
  useEffect(() => {
    if (!isBusy) return;
    const startTs = activeJob?.startedAt || downloadStartTimeRef.current || Date.now();
    downloadStartTimeRef.current = startTs;

    const updateTimer = () => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - startTs) / 1000)));
    };
    updateTimer();
    const timer = setInterval(updateTimer, 500);
    return () => clearInterval(timer);
  }, [isBusy, activeJob?.startedAt]);

  // Handle clipboard paste
  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      setUrl(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Please press Ctrl+V to paste the link manually.');
      setTimeout(() => setError(''), 4000);
    }
  };

  // Format seconds to H:MM:SS or M:SS
  const formatDuration = (seconds) => {
    if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '--:--';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hrs > 0) {
      return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // Fetch video or playlist metadata
  const fetchMediaInfo = async (e, options = {}) => {
    if (e) e.preventDefault();
    const targetUrl = (options.urlOverride || url).trim();
    if (!targetUrl) return;

    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    setLoading(true);
    setError('');
    setMediaInfo(null);
    setActiveJob(null);
    setTrackFilter('');

    try {
      const response = await fetch('/api/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetUrl,
          singleOnly: Boolean(options.singleOnly)
        })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to fetch details.');
      }

      setMediaInfo(data);

      if (data.type === 'playlist') {
        setSelectedIds(new Set((data.entries || []).map((entry) => entry.id)));
        setActiveTab('audio');
        setPlaylistQuality('mp3');
      } else {
        setSelectedIds(new Set());
        setActiveTab(data.source === 'spotify' ? 'audio' : 'video');
      }
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  // Helper to subscribe to SSE progress and auto-trigger browser download when done
  const trackJobProgress = (jobId) => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
    }

    const eventSource = new EventSource(`/api/progress/${jobId}`);
    eventSourceRef.current = eventSource;

    eventSource.onmessage = (event) => {
      const jobUpdate = JSON.parse(event.data);

      if (jobUpdate.status === 'not_found') {
        setError('Job session lost.');
        setActiveJob(null);
        eventSource.close();
        eventSourceRef.current = null;
        return;
      }

      setActiveJob(jobUpdate);

      if (jobUpdate.status === 'completed') {
        eventSource.close();
        eventSourceRef.current = null;

        // Trigger browser file download
        const link = document.createElement('a');
        const safeFilename = encodeURIComponent(jobUpdate.filename);
        link.href = `/api/download/${jobId}/${safeFilename}`;
        link.setAttribute('download', jobUpdate.filename);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);

        setTimeout(() => setActiveJob(null), 3500);
      }

      if (jobUpdate.status === 'failed') {
        setError(jobUpdate.error || 'Download failed.');
        setActiveJob(null);
        eventSource.close();
        eventSourceRef.current = null;
      }

      if (jobUpdate.status === 'cancelled') {
        setActiveJob(null);
        setCancelling(false);
        eventSource.close();
        eventSourceRef.current = null;
      }
    };

    eventSource.onerror = () => {
      if (cancelRequestedRef.current) {
        eventSource.close();
        eventSourceRef.current = null;
        return;
      }
      setError('Connection to server lost.');
      setActiveJob(null);
      setCancelling(false);
      eventSource.close();
      eventSourceRef.current = null;
    };
  };

  // Start single video/track download
  const startSingleDownload = async (quality, overrideItem = null) => {
    const target = overrideItem || mediaInfo;
    if (!target) return;

    const now = Date.now();
    downloadStartTimeRef.current = now;
    cancelRequestedRef.current = false;
    setCancelling(false);
    setElapsedSeconds(0);
    setError('');
    setActiveJob({
      type: 'single',
      status: 'connecting',
      progress: 0,
      speed: 'N/A',
      eta: 'Calculating...',
      totalSize: null,
      downloadedSize: null,
      startedAt: now,
      filename: target.title || '',
      error: null
    });

    try {
      const response = await fetch('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: target.url,
          quality,
          title: target.uploader && target.source === 'spotify'
            ? `${target.uploader} - ${target.title}`
            : target.title
        })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to initiate download.');
      }

      // If user clicked Cancel while the initial request was in flight
      if (cancelRequestedRef.current) {
        fetch(`/api/cancel/${data.jobId}`, { method: 'POST' }).catch(() => {});
        setActiveJob(null);
        setCancelling(false);
        return;
      }

      setActiveJob((prev) => (prev ? { ...prev, id: data.jobId } : prev));
      trackJobProgress(data.jobId);
    } catch (err) {
      if (!cancelRequestedRef.current) {
        setError(err.message);
      }
      setActiveJob(null);
      setCancelling(false);
    }
  };

  // Start batch playlist ZIP download
  const startPlaylistDownload = async () => {
    if (!mediaInfo || mediaInfo.type !== 'playlist') return;

    const selectedItems = (mediaInfo.entries || []).filter((entry) => selectedIds.has(entry.id));
    if (selectedItems.length === 0) {
      setError('Please select at least one track to download.');
      return;
    }

    const now = Date.now();
    downloadStartTimeRef.current = now;
    cancelRequestedRef.current = false;
    setCancelling(false);
    setElapsedSeconds(0);
    setError('');
    setActiveJob({
      type: 'playlist',
      status: 'downloading',
      progress: 0,
      totalItems: selectedItems.length,
      completedItems: 0,
      failedItems: 0,
      currentTrack: selectedItems[0].title,
      speed: 'N/A',
      eta: 'Calculating...',
      startedAt: now,
      filename: `${mediaInfo.title || 'Playlist'}.zip`,
      items: selectedItems.map((item, idx) => ({
        index: idx + 1,
        id: item.id,
        title: item.title,
        uploader: item.uploader,
        status: 'queued',
        progress: 0,
        error: null
      }))
    });

    try {
      const response = await fetch('/api/download-playlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playlistTitle: mediaInfo.title,
          quality: playlistQuality,
          items: selectedItems.map((item) => ({
            id: item.id,
            title: item.title,
            uploader: item.uploader,
            url: item.url
          }))
        })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to start playlist download.');
      }

      if (cancelRequestedRef.current) {
        fetch(`/api/cancel/${data.jobId}`, { method: 'POST' }).catch(() => {});
        setActiveJob(null);
        setCancelling(false);
        return;
      }

      setActiveJob((prev) => (prev ? { ...prev, id: data.jobId } : prev));
      trackJobProgress(data.jobId);
    } catch (err) {
      if (!cancelRequestedRef.current) {
        setError(err.message);
      }
      setActiveJob(null);
      setCancelling(false);
    }
  };

  // Cancel any active download (single video/audio or playlist)
  const cancelActiveJob = async () => {
    cancelRequestedRef.current = true;
    setCancelling(true);
    const jobId = activeJob?.id;

    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    if (jobId) {
      try {
        await fetch(`/api/cancel/${jobId}`, { method: 'POST' });
      } catch {}
    }

    setActiveJob(null);
    setCancelling(false);
  };

  // Playlist selection helpers
  const toggleTrackSelection = (id) => {
    if (isBusy) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const filteredEntries = useMemo(() => {
    if (!mediaInfo || mediaInfo.type !== 'playlist') return [];
    const q = trackFilter.trim().toLowerCase();
    if (!q) return mediaInfo.entries || [];
    return (mediaInfo.entries || []).filter(
      (entry) =>
        (entry.title || '').toLowerCase().includes(q) ||
        (entry.uploader || '').toLowerCase().includes(q)
    );
  }, [mediaInfo, trackFilter]);

  const allFilteredSelected =
    filteredEntries.length > 0 && filteredEntries.every((entry) => selectedIds.has(entry.id));

  const toggleSelectAllFiltered = () => {
    if (isBusy) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        filteredEntries.forEach((entry) => next.delete(entry.id));
      } else {
        filteredEntries.forEach((entry) => next.add(entry.id));
      }
      return next;
    });
  };

  // Map track ID -> live batch status item
  const liveItemStatusMap = useMemo(() => {
    const map = new Map();
    if (activeJob?.type === 'playlist' && Array.isArray(activeJob.items)) {
      activeJob.items.forEach((item) => map.set(item.id, item));
    }
    return map;
  }, [activeJob]);

  const handlePlaylistTabSwitch = (tab) => {
    setActiveTab(tab);
    if (tab === 'audio' && !['mp3', 'm4a'].includes(playlistQuality)) {
      setPlaylistQuality('mp3');
    } else if (tab === 'video' && ['mp3', 'm4a'].includes(playlistQuality)) {
      setPlaylistQuality('720p');
    }
  };

  return (
    <div className="app-container">
      {/* Header */}
      <header className="header">
        <div className="logo-container">
          <div className="logo-icon">
            <Download size={28} />
          </div>
          <h1 className="logo-text">YT Downloader</h1>
        </div>
        <p className="header-subtitle">
          Download single tracks, videos, or full playlists from YouTube, YouTube Music, Spotify, SoundCloud, TikTok, and 1000+ platforms as MP3, M4A, or MP4.
        </p>
      </header>

      {/* Main Download Card */}
      <main className="main-card">
        {error && (
          <div className="error-message">
            <AlertTriangle size={18} />
            <span>{error}</span>
          </div>
        )}

        {/* Input box */}
        <form onSubmit={fetchMediaInfo} className="input-group-container">
          <div className="input-icon">
            <Link size={20} />
          </div>
          <input
            type="text"
            className="url-input"
            placeholder="Paste a video, track, or playlist URL (YouTube, Spotify, SoundCloud...)"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={loading || isBusy}
          />
          <button
            type="button"
            className="paste-button"
            onClick={handlePaste}
            disabled={loading || isBusy}
          >
            {copied ? <Check size={16} /> : <Clipboard size={16} />}
            {copied ? 'Copied' : 'Paste'}
          </button>
          <button
            type="submit"
            className="download-btn"
            disabled={loading || !url.trim() || isBusy}
          >
            {loading ? (
              <RefreshCw
                className="spinner"
                size={18}
                style={{ border: 'none', animation: 'spin 1s linear infinite' }}
              />
            ) : (
              <Play size={18} />
            )}
            {loading ? 'Processing' : 'Start'}
          </button>
        </form>

        {/* Loading Spinner */}
        {loading && (
          <div className="loading-container">
            <div className="spinner"></div>
            <p className="loading-text">Analyzing URL & loading tracks, please wait...</p>
          </div>
        )}

        {/* SINGLE VIDEO / TRACK VIEW */}
        {mediaInfo && mediaInfo.type !== 'playlist' && !loading && (
          <div className="results-card">
            <div className="video-detail-grid">
              {/* Left Column: Thumbnail */}
              <div className="thumbnail-wrapper">
                {mediaInfo.thumbnail ? (
                  <img
                    src={mediaInfo.thumbnail}
                    alt={mediaInfo.title}
                    className="thumbnail-img"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="thumbnail-placeholder">
                    <Music size={40} />
                  </div>
                )}
                <span className="duration-badge">{formatDuration(mediaInfo.duration)}</span>
              </div>

              {/* Right Column: Title & Quality Selector */}
              <div className="video-info-content">
                <div>
                  {mediaInfo.source === 'spotify' && (
                    <span className="source-pill spotify">Spotify Track • Matched via YouTube</span>
                  )}
                  <h3 className="video-title">{mediaInfo.title}</h3>
                  <p className="video-author">By {mediaInfo.uploader}</p>
                </div>

                {/* Tabs for formats */}
                <div>
                  <div className="tabs">
                    <button
                      className={`tab-btn ${activeTab === 'video' ? 'active' : ''}`}
                      onClick={() => setActiveTab('video')}
                      disabled={isBusy}
                    >
                      Video (MP4)
                    </button>
                    <button
                      className={`tab-btn ${activeTab === 'audio' ? 'active' : ''}`}
                      onClick={() => setActiveTab('audio')}
                      disabled={isBusy}
                    >
                      Audio (MP3/M4A)
                    </button>
                  </div>

                  {activeTab === 'video' ? (
                    <div className="quality-list">
                      {(mediaInfo.availableResolutions || [])
                        .filter((res) => res.supported)
                        .map((res) => (
                          <div key={res.value} className="quality-item">
                            <div className="quality-label">
                              <Video size={16} />
                              <span>{res.label}</span>
                              <span
                                className={`quality-badge${
                                  res.value === '4k'
                                    ? ' badge-4k'
                                    : res.value === '1440p'
                                      ? ' badge-2k'
                                      : ''
                                }`}
                              >
                                {res.badge || 'MP4'}
                              </span>
                            </div>
                            <div className="quality-actions">
                              <button
                                className="download-link-btn"
                                onClick={() => startSingleDownload(res.value)}
                                disabled={isBusy}
                              >
                                <Download size={14} />
                                Download
                              </button>
                            </div>
                          </div>
                        ))}
                    </div>
                  ) : (
                    <div className="quality-list">
                      <div className="quality-item">
                        <div className="quality-label">
                          <Music size={16} />
                          <span>High Quality Audio (320kbps)</span>
                          <span className="quality-badge audio">MP3</span>
                        </div>
                        <div className="quality-actions">
                          <button
                            className="download-link-btn"
                            onClick={() => startSingleDownload('mp3')}
                            disabled={isBusy}
                          >
                            <Download size={14} />
                            Download
                          </button>
                        </div>
                      </div>
                      <div className="quality-item">
                        <div className="quality-label">
                          <Music size={16} />
                          <span>High Quality M4A Audio</span>
                          <span className="quality-badge audio">M4A</span>
                        </div>
                        <div className="quality-actions">
                          <button
                            className="download-link-btn"
                            onClick={() => startSingleDownload('m4a')}
                            disabled={isBusy}
                          >
                            <Download size={14} />
                            Download
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* PLAYLIST VIEW */}
        {mediaInfo && mediaInfo.type === 'playlist' && !loading && (
          <div className="results-card playlist-section">
            {/* Playlist Summary Header */}
            <div className="playlist-header">
              <div className="playlist-cover-wrapper">
                {mediaInfo.thumbnail ? (
                  <img
                    src={mediaInfo.thumbnail}
                    alt={mediaInfo.title}
                    className="thumbnail-img"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <div className="thumbnail-placeholder">
                    <ListMusic size={36} />
                  </div>
                )}
                <span className="duration-badge">
                  {mediaInfo.totalCount} {mediaInfo.totalCount === 1 ? 'track' : 'tracks'}
                </span>
              </div>

              <div className="playlist-meta">
                <div className="playlist-badges">
                  <span
                    className={`source-pill ${mediaInfo.source === 'spotify' ? 'spotify' : 'playlist'}`}
                  >
                    <ListMusic size={13} />
                    {mediaInfo.source === 'spotify'
                      ? 'Spotify Playlist • Matched via YouTube'
                      : 'Playlist'}
                  </span>
                  {mediaInfo.truncated && (
                    <span className="source-pill warning">First 100 tracks loaded</span>
                  )}
                </div>

                <h3 className="video-title">{mediaInfo.title}</h3>
                <p className="video-author" style={{ marginBottom: '0.75rem' }}>
                  By {mediaInfo.uploader}
                </p>

                {mediaInfo.hasSingleVideoFallback && (
                  <button
                    type="button"
                    className="single-fallback-btn"
                    onClick={() => fetchMediaInfo(null, { singleOnly: true })}
                    disabled={isBusy}
                  >
                    Only want the single video from this link? Switch to single video
                  </button>
                )}
              </div>
            </div>

            {/* Format Picker & Download ZIP Bar */}
            <div className="playlist-controls-panel">
              <div className="playlist-format-col">
                <div className="tabs playlist-tabs">
                  <button
                    type="button"
                    className={`tab-btn ${activeTab === 'audio' ? 'active' : ''}`}
                    onClick={() => handlePlaylistTabSwitch('audio')}
                    disabled={isBusy}
                  >
                    Audio (MP3 / M4A)
                  </button>
                  <button
                    type="button"
                    className={`tab-btn ${activeTab === 'video' ? 'active' : ''}`}
                    onClick={() => handlePlaylistTabSwitch('video')}
                    disabled={isBusy}
                  >
                    Video (MP4)
                  </button>
                </div>

                <div className="format-pill-group">
                  {(activeTab === 'audio' ? PLAYLIST_AUDIO_OPTIONS : PLAYLIST_VIDEO_OPTIONS).map(
                    (opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`format-pill ${playlistQuality === opt.value ? 'selected' : ''}`}
                        onClick={() => setPlaylistQuality(opt.value)}
                        disabled={isBusy}
                      >
                        <span className="format-pill-main">{opt.label}</span>
                        <span className="format-pill-desc">{opt.desc}</span>
                      </button>
                    )
                  )}
                </div>
              </div>

              <div className="playlist-cta-col">
                <button
                  type="button"
                  className="download-btn zip-download-btn"
                  onClick={startPlaylistDownload}
                  disabled={isBusy || selectedIds.size === 0}
                >
                  <Archive size={18} />
                  Download {selectedIds.size}{' '}
                  {selectedIds.size === 1 ? 'Track' : 'Tracks'} (.ZIP)
                </button>
              </div>
            </div>

            {/* Selection Toolbar + Filter */}
            <div className="tracklist-toolbar">
              <button
                type="button"
                className="select-all-btn"
                onClick={toggleSelectAllFiltered}
                disabled={isBusy || filteredEntries.length === 0}
              >
                {allFilteredSelected ? <CheckSquare size={17} /> : <Square size={17} />}
                <span>{allFilteredSelected ? 'Deselect All' : 'Select All'}</span>
              </button>

              <span className="selection-count">
                {selectedIds.size} of {mediaInfo.entries.length} selected
              </span>

              {mediaInfo.entries.length > 6 && (
                <div className="track-search-box">
                  <Search size={14} />
                  <input
                    type="text"
                    placeholder="Filter tracks..."
                    value={trackFilter}
                    onChange={(e) => setTrackFilter(e.target.value)}
                  />
                </div>
              )}
            </div>

            {/* Track List */}
            <div className="tracklist-container">
              {filteredEntries.map((entry) => {
                const isSelected = selectedIds.has(entry.id);
                const liveStatus = liveItemStatusMap.get(entry.id);

                return (
                  <div
                    key={entry.id}
                    className={`track-row ${isSelected ? 'selected' : ''} ${
                      liveStatus ? `status-${liveStatus.status}` : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="track-check-btn"
                      onClick={() => toggleTrackSelection(entry.id)}
                      disabled={isBusy}
                      aria-label={`Select ${entry.title}`}
                    >
                      {isSelected ? <CheckSquare size={18} /> : <Square size={18} />}
                    </button>

                    <span className="track-index">
                      {String(entry.index).padStart(2, '0')}
                    </span>

                    <div className="track-thumb">
                      {entry.thumbnail ? (
                        <img
                          src={entry.thumbnail}
                          alt=""
                          referrerPolicy="no-referrer"
                          loading="lazy"
                        />
                      ) : (
                        <Music size={16} />
                      )}
                    </div>

                    <div className="track-info" onClick={() => toggleTrackSelection(entry.id)}>
                      <div className="track-title" title={entry.title}>
                        {entry.title}
                      </div>
                      <div className="track-uploader" title={entry.uploader}>
                        {entry.uploader}
                      </div>
                    </div>

                    <div className="track-right">
                      {liveStatus ? (
                        <span className={`track-status-pill ${liveStatus.status}`}>
                          {liveStatus.status === 'queued' && (
                            <>
                              <Clock size={12} /> Queued
                            </>
                          )}
                          {liveStatus.status === 'downloading' && (
                            <>{Math.round(liveStatus.progress || 0)}%</>
                          )}
                          {liveStatus.status === 'converting' && <>Converting...</>}
                          {liveStatus.status === 'completed' && (
                            <>
                              <CheckCircle2 size={12} /> Done
                            </>
                          )}
                          {liveStatus.status === 'failed' && (
                            <span title={liveStatus.error || 'Failed'}>
                              <XCircle size={12} /> Failed
                            </span>
                          )}
                        </span>
                      ) : (
                        <>
                          <span className="track-duration">{formatDuration(entry.duration)}</span>
                          <button
                            type="button"
                            className="track-single-dl-btn"
                            title={`Download just this track as ${playlistQuality.toUpperCase()}`}
                            onClick={() => startSingleDownload(playlistQuality, entry)}
                            disabled={isBusy}
                          >
                            <Download size={14} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}

              {filteredEntries.length === 0 && (
                <div className="tracklist-empty">No tracks match &ldquo;{trackFilter}&rdquo;.</div>
              )}
            </div>
          </div>
        )}

        {/* Real-time Progress Indicator */}
        {activeJob && (
          <div className="progress-card">
            <div className="progress-header">
              <span className="progress-title">
                <FileDown
                  size={18}
                  style={{
                    animation:
                      activeJob.status === 'downloading' || activeJob.status === 'zipping'
                        ? 'spin 2s linear infinite'
                        : 'none'
                  }}
                />
                {activeJob.type === 'playlist' ? (
                  <>
                    {activeJob.status === 'downloading' &&
                      `Downloading playlist (${activeJob.completedItems + activeJob.failedItems} / ${activeJob.totalItems})...`}
                    {activeJob.status === 'zipping' && 'Packaging tracks into ZIP archive...'}
                    {activeJob.status === 'completed' &&
                      `ZIP Ready! Downloading ${activeJob.completedItems} ${
                        activeJob.completedItems === 1 ? 'track' : 'tracks'
                      }${activeJob.failedItems > 0 ? ` (${activeJob.failedItems} skipped)` : ''}...`}
                  </>
                ) : (
                  <>
                    {activeJob.status === 'connecting' && 'Starting download connection...'}
                    {activeJob.status === 'starting' && 'Preparing media stream...'}
                    {activeJob.status === 'downloading' && 'Downloading media...'}
                    {activeJob.status === 'converting' && 'Processing with FFmpeg...'}
                    {activeJob.status === 'completed' && 'Download Complete! Saving to browser...'}
                  </>
                )}
              </span>

              <div className="progress-header-right">
                <span className="progress-percentage">{Math.round(activeJob.progress || 0)}%</span>
                {isBusy && (
                  <button
                    type="button"
                    className="cancel-job-btn"
                    onClick={cancelActiveJob}
                    disabled={cancelling}
                    title="Cancel download"
                  >
                    <X size={14} />
                    {cancelling ? 'Cancelling...' : 'Cancel'}
                  </button>
                )}
              </div>
            </div>

            <div className="progress-bar-bg">
              <div
                className="progress-bar-fill"
                style={{ width: `${activeJob.progress || 0}%` }}
              ></div>
            </div>

            <div className="progress-status-desc">
              {activeJob.type === 'playlist' ? (
                <>
                  <span className="current-track-label" title={activeJob.currentTrack}>
                    {activeJob.currentTrack || 'Preparing...'}
                  </span>
                  <div className="progress-live-metrics">
                    <span className="live-metric-pill">
                      <Clock size={12} />
                      Elapsed: {formatDuration(elapsedSeconds)}
                    </span>
                    <span>ETA: {activeJob.eta || 'Calculating...'}</span>
                    {activeJob.speed && activeJob.speed !== 'N/A' && (
                      <span>Speed: {activeJob.speed}</span>
                    )}
                    <span>
                      Done: {activeJob.completedItems}
                      {activeJob.failedItems > 0 ? ` • Failed: ${activeJob.failedItems}` : ''}
                    </span>
                  </div>
                </>
              ) : (
                <>
                  <div className="progress-live-metrics">
                    <span className="live-metric-pill">
                      <Clock size={12} />
                      Elapsed: {formatDuration(elapsedSeconds)}
                    </span>
                    <span>ETA: {activeJob.eta || 'Calculating...'}</span>
                  </div>
                  <div className="progress-live-metrics">
                    {activeJob.totalSize && (
                      <span>
                        {activeJob.downloadedSize
                          ? `${activeJob.downloadedSize} / ${activeJob.totalSize}`
                          : activeJob.totalSize}
                      </span>
                    )}
                    <span>Speed: {activeJob.speed || 'N/A'}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="footer">
        <div className="footer-links">
          <a href="#" onClick={(e) => e.preventDefault()}>
            Terms of Service
          </a>
          <a href="#" onClick={(e) => e.preventDefault()}>
            Privacy Policy
          </a>
          <a href="#" onClick={(e) => e.preventDefault()}>
            Contact Us
          </a>
        </div>
        <p>
          &copy; {new Date().getFullYear()} Video Downloader. For personal &amp; educational use only.
          All rights reserved.
        </p>
      </footer>
    </div>
  );
}
