# Install on Windows

English · [Русский](install-windows.ru.md)

**Coming in step 6.** Windows support is planned as its own step: a startup task that runs pleed at login, engine defaults for Windows, and an end-to-end test on a fresh Windows 11 install, from this page to a first transcript. This page gets the full guide when that step lands. Until then, use [macOS](install-macos.md).

pleed does not run on Windows yet: the background service and the locking that keeps two processes from writing the same pairing files at once are implemented only for macOS and Linux so far. Settings will live in `%LOCALAPPDATA%\pleed\pleed\config.toml`, API keys in the Windows Credential Manager, and the local engine will be `faster-whisper` (CPU, or CUDA on NVIDIA cards).
