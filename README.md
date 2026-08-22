# BLOB SLASH

A webcam motion-controlled jelly slicing game. Wave a hand at the camera and a squishy blob follows you — swing fast to slice flying jellies.

No libraries, no build step. Motion tracking is frame differencing on a downscaled camera feed.

**Play**: after GitHub Pages is on, the game lives at
`https://kholoodjenansajid.github.io/blobslash/`

The camera only works over HTTPS or `localhost`. Opening the HTML file from disk will block it — use a local server instead.

## How to play

1. Click **Use camera** (or **Use mouse** if you have no webcam).
2. Wave until the calibration bar fills.
3. Slice jellies. Chain hits for a multiplier.
4. Avoid bombs. Let a jelly fall and you lose a life.

Dock at the bottom: sensitivity, mirror, camera feed, sound.

## Local preview

```bash
python -m http.server 8000
```

Then open http://localhost:8000/

## Files

- `index.html` — shell, HUD, menus
- `style.css` — layout and theme
- `game.js` — motion tracker, jelly physics, gameplay
