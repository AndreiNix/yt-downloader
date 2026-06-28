# Use Node.js base image
FROM node:20-slim

# Install system dependencies: Python3 (required for yt-dlp) and ffmpeg (required for audio/video merging)
RUN apt-get update && apt-get install -y \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Install yt-dlp directly
RUN curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp

# Set working directory
WORKDIR /app

# Copy package configuration
COPY package*.json ./

# Install dependencies
RUN npm ci

# Copy the rest of the application files
COPY . .

# Build the frontend production assets
RUN npm run build

# Expose port 5000 for the Express server
EXPOSE 5000
ENV PORT=5000
ENV NODE_ENV=production

# Start the application
CMD ["npm", "start"]
