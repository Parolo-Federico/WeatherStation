#!/usr/bin/env python3
"""weather-station server for the Lab Monitoring dashboard.

URL FOR WEBSITE: https://parolo-federico.github.io/WeatherStation/

Serves  GET /data  ->  {"data": [ {id, position, temperature, humidity,
luminosity, timestamp}, ... ]}   (same format the dashboard expects).

Every --interval seconds one new random sample is added for every
workstation of every lab. Only the Python standard library is used.

Examples
    python server.py
    python server.py --labs LAP1 LAP2 LAS LEN OEN-1 OEN-2 -- temp 5 20 --stations 30 --interval 5
    python server.py --temp 20 28 --hum 40 60 --lum 300 800 --smooth
    python server.py --web .          # also serves index.html/main.js/styles.css
"""
import argparse
import functools
import json
import random
import threading
import uuid
from collections import deque
from datetime import datetime, timedelta
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

METRICS = ("temperature", "humidity", "luminosity")
TS_FORMAT = "%Y-%m-%d %H:%M:%S"


class Simulator:
    def __init__(self, labs, stations, ranges, history, max_samples, smooth, interval):
        self.lock = threading.Lock()
        self.ranges = ranges
        self.smooth = smooth
        self.interval = interval
        # one sensor per workstation: position "LAP1-0" ... "LAP1-N" (0 = teacher desk)
        self.sensors = {}
        for lab in labs:
            for n in range(stations + 1):
                pos = f"{lab}-{n}"
                self.sensors[pos] = {"id": uuid.uuid4().hex[:10], "last": {}, "samples": deque(maxlen=max_samples)}
        # pre-fill some history so the charts are not empty at start
        now = datetime.now()
        for i in range(history, 0, -1):
            self.tick(now - timedelta(seconds=i * interval))
        self.tick(now)

    def _value(self, sensor, metric):
        lo, hi = self.ranges[metric]
        prev = sensor["last"].get(metric)
        if self.smooth and prev is not None:       # small random step from the previous value
            step = (hi - lo) * 0.05
            v = min(hi, max(lo, prev + random.uniform(-step, step)))
        else:                                       # independent uniform value inside the interval
            v = random.uniform(lo, hi)
        sensor["last"][metric] = v
        return round(v, 1)

    def tick(self, when):
        ts = when.strftime(TS_FORMAT)
        with self.lock:
            for pos, s in self.sensors.items():
                sample = {"id": s["id"], "position": pos}
                for m in METRICS:
                    sample[m] = self._value(s, m)
                sample["timestamp"] = ts
                s["samples"].append(sample)

    def snapshot(self):
        with self.lock:
            rows = [x for s in self.sensors.values() for x in s["samples"]]
        rows.sort(key=lambda r: (r["timestamp"], r["position"]))
        return rows

    def run(self, stop):
        while not stop.wait(self.interval):
            self.tick(datetime.now())


class Handler(SimpleHTTPRequestHandler):
    sim = None
    web_dir = None

    def do_GET(self):
        if self.path.split("?")[0] == "/data":
            body = json.dumps({"data": self.sim.snapshot()}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")   # lets the page be served from elsewhere
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)
        elif self.web_dir:
            super().do_GET()                                        # static files (optional)
        else:
            self.send_error(404, "Only /data is served (use --web DIR for the page)")

    def log_message(self, fmt, *args):
        if args and "/data" in str(args[0]):                        # skip the polling noise
            return
        super().log_message(fmt, *args)


def range_arg(name):
    return dict(nargs=2, type=float, metavar=("MIN", "MAX"), help=f"{name} interval")


def main():
    p = argparse.ArgumentParser(description="Random data server for the Lab Monitoring dashboard")
    p.add_argument("--labs", nargs="+", default=["LAP1", "LAP2", "LAP3"], help="lab names (default: LAP1 LAP2 LAP3)")
    p.add_argument("--stations", type=int, default=10, help="workstations per lab: creates ids 0..N, 0 = teacher desk (max 30, default 10)")
    p.add_argument("--interval", type=int, default=5, help="seconds between new samples, >= 1 (default 5)")
    p.add_argument("--history", type=int, default=20, help="samples already available at start (default 20)")
    p.add_argument("--max-samples", type=int, default=200, help="samples kept per workstation (default 200)")
    p.add_argument("--temp", default=[19, 30], **range_arg("temperature (°C), default 19 30"))
    p.add_argument("--hum", default=[35, 65], **range_arg("humidity (%%), default 35 65"))
    p.add_argument("--lum", default=[200, 900], **range_arg("luminosity, default 200 900"))
    p.add_argument("--smooth", action="store_true", help="random walk instead of independent random values")
    p.add_argument("--host", default="127.0.0.1", help="bind address (use 0.0.0.0 to reach it from other PCs)")
    p.add_argument("--port", type=int, default=3000, help="port (default 3000)")
    p.add_argument("--web", metavar="DIR", help="also serve the dashboard files from DIR (same origin, no CORS needed)")
    a = p.parse_args()

    if a.interval < 1:
        p.error("--interval must be >= 1 (timestamps have 1 second resolution)")
    if not 0 <= a.stations <= 30:
        p.error("--stations must be between 0 and 30 (the heatmap grid has desks 1..30)")
    for name in ("temp", "hum", "lum"):
        lo, hi = getattr(a, name)
        if lo > hi:
            p.error(f"--{name}: MIN must be <= MAX")

    ranges = {"temperature": a.temp, "humidity": a.hum, "luminosity": a.lum}
    sim = Simulator(a.labs, a.stations, ranges, a.history, a.max_samples, a.smooth, a.interval)
    Handler.sim, Handler.web_dir = sim, a.web

    stop = threading.Event()
    threading.Thread(target=sim.run, args=(stop,), daemon=True).start()

    handler = functools.partial(Handler, directory=a.web) if a.web else Handler
    server = ThreadingHTTPServer((a.host, a.port), handler)
    print(f"Labs: {', '.join(a.labs)} | workstations per lab: 0..{a.stations} | new data every {a.interval}s")
    print(f"Data:      http://{a.host}:{a.port}/data")
    if a.web:
        print(f"Dashboard: http://{a.host}:{a.port}/index.html")
    print("Ctrl+C to stop")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        server.server_close()


if __name__ == "__main__":
    main()
