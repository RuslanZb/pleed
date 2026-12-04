"""pleed: per-participant call transcription daemon."""

__version__ = "0.1.0"
PROTOCOL_VERSION = 1

# Pinned Chrome extension id, derived from the public key in extension/key.pub.txt (the build
# puts that key in the Chrome manifest). tests/test_extension_id.py checks the two agree.
CHROME_EXTENSION_ID = "cnokcjdnaaajcbamnobojkeecjhgoikg"
