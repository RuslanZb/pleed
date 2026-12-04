# pleed daemon

Local daemon of pleed: it receives per-participant audio tracks from the browser
extension and transcribes them. See the repository README for the full documentation.

License: MIT.

## Third-party files

- `src/pleed/models/silero_vad.onnx`: the Silero VAD v5 model from
  [snakers4/silero-vad](https://github.com/snakers4/silero-vad), MIT license
  (Copyright (c) 2020-present Silero Team); its full license text is
  [`src/pleed/models/LICENSE.silero-vad`](https://github.com/Zaitun101/pleed/blob/main/daemon/src/pleed/models/LICENSE.silero-vad). Both ship inside
  the wheel. The model runs on CPU through `onnxruntime`; it is used to find speech regions before
  transcription.
- `tests/fixtures/audio/speech_ru.wav`: a 6 s synthetic text-to-speech clip generated for the
  tests (no real recording); regenerated with macOS `say` and `afconvert`.
