"""Serve the website to one local Playwright run."""

from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys


class WebsiteServer(ThreadingHTTPServer):
    # A browser can open six connections at once for a page and its assets.
    # Some Python versions queue only five connections before accept().
    request_queue_size = 64


if __name__ == "__main__":
    docs = Path(__file__).resolve().parents[2] / "docs"
    handler = partial(SimpleHTTPRequestHandler, directory=str(docs))
    with WebsiteServer(("127.0.0.1", int(sys.argv[1])), handler) as server:
        server.serve_forever()
