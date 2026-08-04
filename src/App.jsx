import React, { useState, useEffect } from 'react';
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
  FileDown 
} from 'lucide-react';

export default function App() {
  const [url, setUrl] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [videoInfo, setVideoInfo] = useState(null);
  const [activeTab, setActiveTab] = useState('video'); // 'video' | 'audio'
  const [copied, setCopied] = useState(false);
  
  // Progress states
  const [activeJob, setActiveJob] = useState(null);

  // Handle clipboard paste
  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      setUrl(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      // Clipboard API might be blocked, tell user to paste manually
      setError('Please press Ctrl+V to paste the link manually.');
      setTimeout(() => setError(''), 4000);
    }
  };

  // Format seconds to H:MM:SS or M:SS
  const formatDuration = (seconds) => {
    if (!seconds) return '0:00';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hrs > 0) {
      return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // Fetch YouTube video metadata
  const fetchVideoInfo = async (e) => {
    if (e) e.preventDefault();
    if (!url.trim()) return;

    setLoading(true);
    setError('');
    setVideoInfo(null);
    setActiveJob(null);

    try {
      const response = await fetch('/api/info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to fetch video details.');
      }

      setVideoInfo(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  // Start download and stream progress
  const startDownload = async (quality) => {
    if (!videoInfo) return;

    setError('');
    setActiveJob({
      status: 'connecting',
      progress: 0,
      speed: 'N/A',
      eta: 'N/A',
      filename: '',
      error: null
    });

    try {
      const response = await fetch('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: videoInfo.url,
          quality,
          title: videoInfo.title
        })
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to initiate download.');
      }

      const { jobId } = data;

      // Connect to SSE for progress tracking
      const eventSource = new EventSource(`/api/progress/${jobId}`);

      eventSource.onmessage = (event) => {
        const jobUpdate = JSON.parse(event.data);
        
        if (jobUpdate.status === 'not_found') {
          setError('Job session lost.');
          setActiveJob(null);
          eventSource.close();
          return;
        }

        setActiveJob(jobUpdate);

        if (jobUpdate.status === 'completed') {
          eventSource.close();
          
          // Trigger browser file download
          const link = document.createElement('a');
          const safeFilename = encodeURIComponent(jobUpdate.filename);
          link.href = `/api/download/${jobId}/${safeFilename}`;
          link.setAttribute('download', jobUpdate.filename);
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);

          // Clear active job after download starts
          setTimeout(() => setActiveJob(null), 2000);
        }

        if (jobUpdate.status === 'failed') {
          setError(jobUpdate.error || 'Download failed.');
          setActiveJob(null);
          eventSource.close();
        }
      };

      eventSource.onerror = () => {
        setError('Connection to server lost. Retrying...');
        eventSource.close();
      };

    } catch (err) {
      setError(err.message);
      setActiveJob(null);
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
          Download videos from YouTube, Twitter, Instagram, TikTok, and 1000+ platforms in up to 4K MP4 or MP3 — no watermarks, no limits.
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
        <form onSubmit={fetchVideoInfo} className="input-group-container">
          <div className="input-icon">
            <Link size={20} />
          </div>
          <input 
            type="text" 
            className="url-input" 
            placeholder="Paste video URL from YouTube, TikTok, Twitter, Instagram and more..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            disabled={loading || (activeJob && activeJob.status !== 'completed')}
          />
          <button 
            type="button" 
            className="paste-button" 
            onClick={handlePaste}
            disabled={loading || (activeJob && activeJob.status !== 'completed')}
          >
            {copied ? <Check size={16} /> : <Clipboard size={16} />}
            {copied ? 'Copied' : 'Paste'}
          </button>
          <button 
            type="submit" 
            className="download-btn"
            disabled={loading || !url.trim() || (activeJob && activeJob.status !== 'completed')}
          >
            {loading ? <RefreshCw className="spinner" size={18} style={{ border: 'none', animation: 'spin 1s linear infinite' }} /> : <Play size={18} />}
            {loading ? 'Processing' : 'Start'}
          </button>
        </form>

        {/* Loading Spinner */}
        {loading && (
          <div className="loading-container">
            <div className="spinner"></div>
            <p className="loading-text">Analyzing video details, please wait...</p>
          </div>
        )}

        {/* Results / Download Options */}
        {videoInfo && !loading && (
          <div className="results-card">
            <div className="video-detail-grid">
              {/* Left Column: Thumbnail */}
              <div className="thumbnail-wrapper">
                <img 
                  src={videoInfo.thumbnail} 
                  alt={videoInfo.title} 
                  className="thumbnail-img"
                  referrerPolicy="no-referrer"
                />
                <span className="duration-badge">{formatDuration(videoInfo.duration)}</span>
              </div>

              {/* Right Column: Title & Quality Selector */}
              <div className="video-info-content">
                <div>
                  <h3 className="video-title">{videoInfo.title}</h3>
                  <p className="video-author">By {videoInfo.uploader}</p>
                </div>

                {/* Tabs for formats */}
                <div>
                  <div className="tabs">
                    <button 
                      className={`tab-btn ${activeTab === 'video' ? 'active' : ''}`}
                      onClick={() => setActiveTab('video')}
                      disabled={activeJob}
                    >
                      Video (MP4)
                    </button>
                    <button 
                      className={`tab-btn ${activeTab === 'audio' ? 'active' : ''}`}
                      onClick={() => setActiveTab('audio')}
                      disabled={activeJob}
                    >
                      Audio (MP3/M4A)
                    </button>
                  </div>

                  {/* Options List */}
                  {activeTab === 'video' ? (
                    <div className="quality-list">
                      {videoInfo.availableResolutions.filter(res => res.supported).map((res) => (
                        <div key={res.value} className="quality-item">
                          <div className="quality-label">
                            <Video size={16} />
                            <span>{res.label}</span>
                            <span className={`quality-badge${res.value === '4k' ? ' badge-4k' : res.value === '1440p' ? ' badge-2k' : ''}`}>
                              {res.badge || 'MP4'}
                            </span>
                          </div>
                          <div className="quality-actions">
                            <button 
                              className="download-link-btn"
                              onClick={() => startDownload(res.value)}
                              disabled={activeJob}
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
                            onClick={() => startDownload('mp3')}
                            disabled={activeJob}
                          >
                            <Download size={14} />
                            Download
                          </button>
                        </div>
                      </div>
                      <div className="quality-item">
                        <div className="quality-label">
                          <Music size={16} />
                          <span>Original M4A Stream</span>
                          <span className="quality-badge audio">M4A</span>
                        </div>
                        <div className="quality-actions">
                          <button 
                            className="download-link-btn"
                            onClick={() => startDownload('m4a')}
                            disabled={activeJob}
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

        {/* Real-time Progress Indicator */}
        {activeJob && (
          <div className="progress-card">
            <div className="progress-header">
              <span className="progress-title">
                <FileDown size={18} className="spinner" style={{ animation: activeJob.status === 'downloading' ? 'spin 2s linear infinite' : 'none' }} />
                {activeJob.status === 'connecting' && 'Starting download connection...'}
                {activeJob.status === 'downloading' && 'Downloading video...'}
                {activeJob.status === 'converting' && 'Merging streams using FFmpeg...'}
                {activeJob.status === 'completed' && 'Download Complete! Saving to browser...'}
              </span>
              <span className="progress-percentage">{Math.round(activeJob.progress)}%</span>
            </div>
            
            <div className="progress-bar-bg">
              <div 
                className="progress-bar-fill" 
                style={{ width: `${activeJob.progress}%` }}
              ></div>
            </div>

            <div className="progress-status-desc">
              <span>Speed: {activeJob.speed}</span>
              <span>ETA: {activeJob.eta}</span>
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="footer">
        <div className="footer-links">
          <a href="#" onClick={(e) => e.preventDefault()}>Terms of Service</a>
          <a href="#" onClick={(e) => e.preventDefault()}>Privacy Policy</a>
          <a href="#" onClick={(e) => e.preventDefault()}>Contact Us</a>
        </div>
        <p>&copy; {new Date().getFullYear()} Video Downloader. For personal & educational use only. All rights reserved.</p>
      </footer>
    </div>
  );
}
