"""In-memory stand-ins for the job's queue and blob clients."""
import shutil
from types import SimpleNamespace


class Queue:
    def __init__(self, *contents, dequeue_count=1):
        self.messages = [SimpleNamespace(content=c, dequeue_count=dequeue_count) for c in contents]
        self.sent = []

    def receive_message(self, visibility_timeout):
        return self.messages[0] if self.messages else None

    def delete_message(self, msg):
        self.messages.remove(msg)

    def send_message(self, content):
        self.sent.append(content)


class Blobs:
    def __init__(self, files):
        self.files = dict(files)

    def list(self, container, prefix):
        return [(n, len(self.read(c, n))) for c, n in self.files if c == container and n.startswith(prefix)]

    def read(self, container, name):
        data = self.files.get((container, name))
        return data if data is None or isinstance(data, bytes) else data.read_bytes()

    def download(self, container, name, path):
        shutil.copyfile(self.files[(container, name)], path)

    def upload(self, container, name, path):
        self.files[(container, name)] = path.read_bytes()

    def write(self, container, name, data):
        self.files[(container, name)] = data
