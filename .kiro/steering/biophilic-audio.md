---
inclusion: fileMatch
fileMatchPattern: "src/audio/**/*"
---

# Procedural Biophilic Soundscape Guidelines

- **Zero external audio files.** Synthesize all audio with the Web Audio API: looping precomputed noise `AudioBuffer`s, `BiquadFilterNode`, `OscillatorNode`, `GainNode`, `DynamicsCompressorNode`. Do not use `ScriptProcessorNode`.
- **Evidence-balanced default mix.** Workplace studies on water-sound masking are mixed, so default to a subtle 1/f pink-noise wind and foliage bed (0.35), a soft low-passed creek murmur (0.22, individually adjustable), and sparse stochastic birdsong (0.18). All layers are adjustable and mutable.
- **No startling spikes.** Every gain change uses an exponential or linear ramp of at least 0.4 s. Route the master through a `DynamicsCompressorNode` and enforce `totalGain <= 0.85`.
- **Autoplay and Safari safety.** Create or resume the `AudioContext` inside a user gesture (`pointerdown` or `keydown`), handle `state === 'suspended'`, and suspend on `document.hidden`.
- **Pure logic in `src/math/audioMath.ts`.** Gain mixing, frequency bounds, and noise generation are testable without Web Audio.
