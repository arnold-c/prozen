# Walkthrough Videos

Drop your recorded demo videos into this directory (`site/public/videos/`). The `<VideoShowcase />` component checks for each file at Astro build time and automatically switches from the storyboard placeholder card to a native HTML5 `<video>` player.

## Expected Filenames

| Filename | Where it appears | Recommended length | Behavior |
| --- | --- | --- | --- |
| `hero-demo.mp4` (+ optional `hero-demo.webm`, `hero-demo-poster.jpg`) | Landing page hero | 15–25s | Muted autoplay loop (`playsinline`) |
| `local-editing.mp4` (+ optional `local-editing.webm`, `local-editing-poster.jpg`) | Local workflow walkthrough | 45–60s | Player with controls |
| `remote-collab.mp4` (+ optional `remote-collab.webm`, `remote-collab-poster.jpg`) | Air-gapped collaboration walkthrough | 60–90s | Player with controls |

## Encoding Tip (`ffmpeg`)

Prefer H.264 `.mp4` (+ optional VP9 `.webm`) over `.gif` for sharp code/prose text and small file sizes:

```bash
# Crisp web-ready MP4 (fast-start streaming, high compatibility)
ffmpeg -i raw-recording.mov \
  -c:v libx264 -crf 22 -preset slow -pix_fmt yuv420p -movflags +faststart \
  -an hero-demo.mp4

# Optional poster frame from t=1s
ffmpeg -ss 00:00:01 -i hero-demo.mp4 -frames:v 1 -q:v 3 hero-demo-poster.jpg
```
