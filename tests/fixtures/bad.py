# Fixture: swallowed exception and timeout-less request.
import requests


def load():
    try:
        return requests.get("https://example.com/api")
    except Exception:
        pass


def load_or_none():
    try:
        return read_thing()
    except Exception:
        return None
