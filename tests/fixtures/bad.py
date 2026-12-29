# Fixture: swallowed exception and timeout-less request.
import requests


def load():
    try:
        return requests.get("https://example.com/api")
    except Exception:
        pass
