# Requirements Document

## Introduction

Natural Birdsong replaces the bird layer of the spec 04 procedural soundscape, which listeners describe as "somewhat electronic". The code confirms the causes: every note is a pure sine with a 6% linear-in-time exponential glide (`BIRD_GLIDE_RATIO = 1.06`), notes last 0.4 to 0.7 s where real songbird syllables mostly last 20 to 250 ms, every note uses the same 20 ms attack and 350 ms release, there is no frequency or amplitude modulation and no harmonic, phrases have only 2 or 3 notes, every bird sits at the same distance, and the only space is a plain feedback echo (`DelayNode`, feedback 0.35, 0.27 s).

This spec adds short syllables with curved pitch contours, trills, amplitude flutter and a faint second harmonic; seeded song templates with per-phrase variation and occasional call-and-response; per-bird distance with air absorption and a gentle diffuse reverb that replaces the echo; and a pure bird-activity parameter (dawn, day, dusk, night) for spec 06. Everything is synthesized in code. The wind and creek layers are unchanged. Every spec 04 guarantee is kept: seeded pure planning in `src/math/`, the frequency band and Nyquist margin, the provable worst-case mix bound of 0.85, ramped control changes, no `ScriptProcessorNode` or `AudioWorklet`, a soft non-overlapping completion cue, micro-break ducking, and a passing `verify:audio`.

## Glossary

- **Bird_Math**: The new pure module `src/math/birdSong.ts`. It imports only from `src/math/` and uses no Web Audio, `three`, or DOM.
- **Audio_Math**: The existing pure module `src/math/audioMath.ts`, which owns `clampFrequency`, `computeSafeMix`, and the peak bounds.
- **Soundscape**: The module `src/audio/soundscape.ts`, which owns the Web Audio graph, the bird scheduler, and the Soundscape_API.
- **Audio_Verifier**: The headless script `scripts/verify-audio.mjs`.
- **Sample_Rate**: The `sampleRate` of the audio context, in Hz; supported range `[22050, 96000]`.
- **Frequency_Band**: The closed interval `[40, 18000]` Hz, further limited to below `0.45 * Sample_Rate` (the Nyquist margin).
- **Syllable**: One continuous bird sound with a duration, a pitch contour, optional trill, optional flutter, a peak gain, and an envelope.
- **Contour**: The slow pitch trajectory of a Syllable: `up`, `down`, `chevron`, or `flat`.
- **Trill**: Sinusoidal frequency modulation of a Syllable with a rate in Hz and a relative depth.
- **Flutter**: Sinusoidal amplitude modulation of a Syllable with a rate in Hz and a depth.
- **Instantaneous_Frequency**: The Contour frequency plus the Trill deviation at a given time.
- **Carson_Bound**: For a Syllable, the interval from `min(Contour) * (1 - trillDepth) - trillRate` to `max(Contour) * (1 + trillDepth) + trillRate`, which contains the Instantaneous_Frequency and the significant FM sidebands.
- **Envelope**: The gain curve of a Syllable, including Flutter, from its start to its end.
- **Harmonic**: A second sine partial at twice the fundamental Instantaneous_Frequency with a fixed per-song gain.
- **Template**: One of four seeded voice types: `warbler` (fast trill), `thrush` (fluty phrase), `whistle` (two-pitch whistle), `chip` (short chip call).
- **Song**: One phrase of 3 to 10 Syllables sung by one bird, with a Template, a pan, a distance, and a Harmonic gain.
- **Bird_Event**: One planned onset holding a call Song and, optionally, a response Song from a second bird.
- **Inter_Onset_Interval**: The time between two consecutive Bird_Event onsets.
- **Bird_Activity**: One of `dawn`, `day`, `dusk`, `night`; selects an Activity_Profile.
- **Activity_Profile**: The per-activity Inter_Onset_Interval range, response probability, Template weights, gain scale, and distance range.
- **Distance_Control**: The output of `birdDistanceControl(distanceM)`: a dry gain, a reverb send gain, and an air-absorption cutoff.
- **Air_Filter**: The per-song one-pole lowpass `IIRFilterNode` that models air absorption.
- **Reverb**: The `ConvolverNode` with `normalize = false` whose stereo impulse is a procedurally generated decaying sparse-noise response.
- **Impulse_L1**: The sum of absolute sample values of one Reverb impulse channel.
- **Bird_Peak**: The constant `BIRD_PEAK` in Audio_Math: the worst-case amplitude of the bird layer per unit bird node gain.
- **Master_Ceiling**: The provable bound `0.85` on the worst-case total amplitude of the mix.
- **Completion_Cue**: The single soft Song that plays after a micro-break completes or is cancelled.
- **Soundscape_API**: The `SoundscapeApi` object returned by `createSoundscape`.

## Requirements

### Requirement 1: Syllable synthesis

**User Story:** As a listener, I want birdsong made of short, curved, modulated syllables, so that the birds sound like birds rather than test tones.

#### Acceptance Criteria

1. THE Bird_Math SHALL produce every Syllable with a duration in `[0.02, 0.25]` seconds.
2. THE Bird_Math SHALL give every Syllable one Contour of `up`, `down`, `chevron`, or `flat`, with a curved (exponential, power, or cubic) trajectory and a ratio between the highest and lowest Contour frequency of at most 2.0.
3. WHERE a Syllable has a Trill, THE Bird_Math SHALL set the Trill rate in `[15, 40]` Hz and the relative Trill depth in `(0, 0.08]`.
4. WHERE a Syllable has Flutter, THE Bird_Math SHALL set the Flutter rate in `[10, 30]` Hz and the Flutter depth in `(0, 0.35]`.
5. THE Bird_Math SHALL set every Song Harmonic gain in `[0, 0.12]`.
6. THE Bird_Math SHALL produce every Envelope with gain exactly 0 at the Syllable start and exactly 0 at the Syllable end, with a raised-cosine attack of at least 3 ms and a raised-cosine release of at least 5 ms.
7. THE Bird_Math SHALL keep every Envelope value, including Flutter, within `[0, peakGain]` with `peakGain` in `(0, 1]`.
8. THE Bird_Math SHALL sample every Syllable frequency curve and Envelope curve at 1000 points per second with at least 16 points, including the exact start and end points.

### Requirement 2: Song templates and phrases

**User Story:** As a listener, I want a few distinct bird voices that vary from phrase to phrase and sometimes answer each other, so that the soundscape feels alive without repeating.

#### Acceptance Criteria

1. THE Bird_Math SHALL provide the four Templates `warbler`, `thrush`, `whistle`, and `chip`, each with the stated syllable count, syllable duration, gap, pitch, Contour, Trill, Flutter, and Harmonic ranges of the design.
2. THE Bird_Math SHALL give every Song between 3 and 10 Syllables, a total duration of at most 2.0 seconds, and a silent gap of at least 15 ms between consecutive Syllables.
3. WHEN the Bird_Math plans a Song, THE Bird_Math SHALL draw a per-phrase pitch factor in `[0.96, 1.04]` and a per-phrase tempo factor in `[0.92, 1.08]` on top of the singing bird's fixed pitch and tempo factors.
4. WHEN the Bird_Math plans a Bird_Event, THE Bird_Math SHALL add a response Song with the Activity_Profile response probability, sung by the second bird of the same Template, starting 0.35 to 0.9 seconds after the call Song ends.
5. THE Bird_Math SHALL place the two birds of one Template on opposite pan sides with an absolute pan in `[0.2, 0.75]` each and distances at least 6 m apart.
6. THE Bird_Math SHALL plan Bird_Events deterministically, so identical seed, horizon, and Bird_Activity give identical output, and a longer horizon returns the shorter horizon's events as a prefix.

### Requirement 3: Distance and space

**User Story:** As a listener, I want birds at different distances in a soft natural space, so that the clearing sounds open and three-dimensional.

#### Acceptance Criteria

1. THE Bird_Math SHALL assign every Song a distance in `[8, 60]` m.
2. THE Bird_Math SHALL map a distance to a Distance_Control whose dry gain is 1 at 8 m and decreases monotonically to about 0.49 at 60 m, whose send gain increases monotonically from 0.35 at 8 m to 0.6 at 60 m, and whose air-absorption cutoff decreases monotonically from 12000 Hz at 8 m to about 4380 Hz at 60 m before the Frequency_Band clamp.
3. THE Soundscape SHALL route each Song through an Air_Filter whose coefficient is derived from the clamped Distance_Control cutoff, with a DC gain of exactly 1 and an impulse response that is non-negative.
4. THE Soundscape SHALL replace the spec 04 feedback echo (`DelayNode`, feedback, and wet return) with the Reverb, fed from each Song's send gain before panning and returning into the bird layer gain.
5. THE Bird_Math SHALL generate the Reverb impulse deterministically per seed at the Sample_Rate as two decorrelated channels of 1.2 seconds with early reflections and a decaying sparse-noise tail, with each channel's Impulse_L1 at most 1 and every sample finite.
6. THE Soundscape SHALL create the Reverb with `normalize = false` before assigning its buffer.

### Requirement 4: Bird activity

**User Story:** As the developer of spec 06, I want one bird-activity setting that changes how often and which birds sing, so that time of day can drive the birdsong later without UI work now.

#### Acceptance Criteria

1. THE Bird_Math SHALL define an Activity_Profile for each Bird_Activity with the Inter_Onset_Interval ranges `dawn [2.5, 7]`, `day [5, 14]`, `dusk [7, 18]`, and `night [45, 120]` seconds.
2. THE Bird_Math SHALL plan every Inter_Onset_Interval within the Activity_Profile range, and SHALL start every Bird_Event at least 0.3 seconds after the previous Bird_Event ends.
3. THE Soundscape SHALL use `day` as the default Bird_Activity.
4. WHILE the Soundscape is running, WHEN `setBirdActivity(activity)` is called with a valid Bird_Activity that differs from the current one, THE Soundscape SHALL plan the following Bird_Events with the new Activity_Profile, starting after any already scheduled bird sound ends, and SHALL keep the already scheduled Bird_Events.
5. WHILE the Soundscape is locked, WHEN `setBirdActivity(activity)` is called with a valid Bird_Activity, THE Soundscape SHALL record the Bird_Activity and use it when the bird scheduler starts.
6. IF `setBirdActivity` is called with a value that is not a Bird_Activity, THEN THE Soundscape SHALL keep the current Bird_Activity.
7. THE Soundscape_API SHALL expose `getBirdActivity()` returning the current Bird_Activity.

### Requirement 5: Frequency safety

**User Story:** As a maintainer, I want every synthesized frequency to stay in band, so that no bird sound aliases or reaches an invalid node value at any sample rate.

#### Acceptance Criteria

1. THE Bird_Math SHALL keep the Carson_Bound of every planned Syllable within `[1500, 7000]` Hz.
2. THE Soundscape SHALL pass every fundamental frequency curve value through `clampFrequency` at the Sample_Rate before scheduling.
3. WHERE a Song has a non-zero Harmonic gain, THE Soundscape SHALL schedule the Harmonic only when twice the Song's upper Carson_Bound is at most `min(18000, 0.45 * Sample_Rate)`.
4. THE Soundscape SHALL derive every Air_Filter cutoff from `clampFrequency` at the Sample_Rate.

### Requirement 6: Mix bound

**User Story:** As a listener, I want the new birds to stay within the same safe loudness ceiling, so that nothing startles me.

#### Acceptance Criteria

1. THE Audio_Math SHALL define `BIRD_PEAK = (1 + HARMONIC_MAX_GAIN) * (BIRD_DRY_MAX + BIRD_SEND_MAX * REVERB_L1)` with `HARMONIC_MAX_GAIN = 0.12`, `BIRD_DRY_MAX = 1`, `BIRD_SEND_MAX = 0.6`, and `REVERB_L1 = 1`, giving `1.792`.
2. THE Audio_Math SHALL keep the worst-case total amplitude of `computeSafeMix` at or below the Master_Ceiling for any layer levels.
3. THE Bird_Math SHALL plan Bird_Events so that at most one Song sounds at any time, including Songs inside one Bird_Event.
4. THE Soundscape SHALL schedule the Completion_Cue so that the Completion_Cue does not overlap any other scheduled Song.

### Requirement 7: Continuity with spec 04

**User Story:** As a listener, I want everything else about the soundscape to behave as before, so that the improvement brings no regressions.

#### Acceptance Criteria

1. THE Soundscape SHALL leave the wind and creek layers, their buffers, filters, LFOs, gains, and creek control unchanged.
2. THE Soundscape SHALL change every persistent control gain only through the spec 04 ramp helper.
3. THE Soundscape SHALL use only `AudioBufferSourceNode`, `BiquadFilterNode`, `IIRFilterNode`, `GainNode`, `StereoPannerNode`, `ConvolverNode`, `OscillatorNode`, and `DynamicsCompressorNode`.
4. WHEN a micro-break enters the `still` or `swell` phase, THE Soundscape SHALL duck the bird layer gain, including the Reverb return, by the spec 04 factor 0.2.
5. WHEN a micro-break completes or is cancelled, THE Soundscape SHALL restore the bird layer and schedule one Completion_Cue whose Syllable peak gains are at most 0.6 of the planned maximum.
6. THE Bird_Math SHALL produce the Completion_Cue deterministically per seed and cue index from the `thrush` or `whistle` Template, with no Trill, a pan of at most 0.375 in magnitude, a distance of 20 m, and no response Song.
7. WHEN the Soundscape is disposed, THE Soundscape SHALL stop every bird oscillator and disconnect every bird node, including the Reverb.

### Requirement 8: Verification and budget

**User Story:** As a maintainer, I want automated checks that the new birds are safe and actually modulated, so that regressions are caught without listening.

#### Acceptance Criteria

1. WHEN the Audio_Verifier renders the full mix and each soloed layer offline, THE Audio_Verifier SHALL require a peak of at most 0.87, no NaN or Infinity, and a non-silent bird solo.
2. WHEN the Audio_Verifier analyzes the offline bird solo render, THE Audio_Verifier SHALL require at least 20 voiced frames, a spread between the 10th and 90th percentile dominant frequency of at least 600 Hz, and at least 25% of consecutive voiced frame pairs whose dominant frequency differs by at least 2 FFT bins.
3. THE build SHALL keep `dist/index.html` at or below 1,048,576 bytes with zero external requests.

