"""Trip planning: which buses to take to get from one place to another.

The plan comes from the agency's schedule (GTFS), not from live positions. It finds the earliest
arrival using a method called RAPTOR: it looks at one more bus ride at a time (so first the
trips with no transfer, then one transfer, then two), and walks between stops that are close.

To keep memory small the schedule is held in compact arrays, and only the trips that run
yesterday evening, today and early tomorrow are kept.
"""

import bisect
import csv
import datetime
import io
import math
import time
import zipfile
from array import array

from .geo import distance_m, is_valid_position

DAY = 86400
WALK_SPEED = 1.2  # meters per second
WALK_DETOUR = 1.3  # streets are longer than a straight line
ACCESS_METERS = 800  # farthest to walk to the first stop or from the last one
TRANSFER_METERS = 250  # farthest to walk between two stops when changing buses
TRANSFER_SECONDS = 45  # time needed to change buses at one stop
MAX_RIDES = 3  # bus rides in one trip (so up to 2 transfers)
HORIZON = 6 * 3600  # do not look further than this far ahead
MAX_DELAY = 30 * 60  # a bus reported later than this is treated as this late
EARLY_TOMORROW = 4 * 3600  # tomorrow's trips are kept only up to this hour
MAX_TRIPS = 400_000
MAX_TIMES = 12_000_000
CELL_LAT = 0.005
CELL_LON = 0.007


class PlannerError(Exception):
    pass


def _secs(text):
    parts = (text or "").strip().split(":")
    if len(parts) != 3:
        return None
    try:
        return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
    except ValueError:
        return None


def _rows(archive, name):
    try:
        info = archive.getinfo(name)
    except KeyError:
        return None
    return csv.reader(io.TextIOWrapper(archive.open(info), encoding="utf-8-sig", errors="replace", newline=""))


def _columns(reader, *names):
    header = [h.strip() for h in next(reader, [])]
    try:
        return [header.index(n) for n in names]
    except ValueError:
        return None


def services_on(archive, day):
    """The service ids that run on a date (a datetime.date), from calendar and calendar_dates."""
    stamp = day.strftime("%Y%m%d")
    weekday = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")[day.weekday()]
    active = set()
    rows = _rows(archive, "calendar.txt")
    if rows is not None:
        header = [h.strip() for h in next(rows, [])]
        idx = {h: i for i, h in enumerate(header)}
        if all(k in idx for k in ("service_id", "start_date", "end_date", weekday)):
            for r in rows:
                try:
                    if r[idx["start_date"]].strip() <= stamp <= r[idx["end_date"]].strip() and r[idx[weekday]].strip() == "1":
                        active.add(r[idx["service_id"]].strip())
                except IndexError:
                    continue
    rows = _rows(archive, "calendar_dates.txt")
    if rows is not None:
        cols = _columns(rows, "service_id", "date", "exception_type")
        if cols:
            for r in rows:
                try:
                    if r[cols[1]].strip() != stamp:
                        continue
                    sid, kind = r[cols[0]].strip(), r[cols[2]].strip()
                except IndexError:
                    continue
                if kind == "1":
                    active.add(sid)
                elif kind == "2":
                    active.discard(sid)
    return active


class Trip:
    __slots__ = ("dep", "arr", "trip_id", "headsign")

    def __init__(self, dep, arr, trip_id, headsign):
        self.dep, self.arr, self.trip_id, self.headsign = dep, arr, trip_id, headsign


class Pattern:
    __slots__ = ("route_id", "stops", "trips")

    def __init__(self, route_id, stops):
        self.route_id, self.stops, self.trips = route_id, stops, []


def _fill(times):
    """Fill blank times (stops that are not timing points) by spreading between known ones."""
    known = [i for i, t in enumerate(times) if t is not None]
    if len(known) < 2:
        return None
    for a, b in zip(known, known[1:]):
        for i in range(a + 1, b):
            times[i] = times[a] + (times[b] - times[a]) * (i - a) // (b - a)
    return times[known[0]: known[-1] + 1], known[0], known[-1]


class Planner:
    """Holds one day's compact schedule and answers 'how do I get from here to there'."""

    def __init__(self):
        self.day = None  # the date the schedule is built for (agency's local date)
        self.stop_ids = []
        self.stop_names = []
        self.stop_lat = []
        self.stop_lon = []
        self.patterns = []
        self.at_stop = {}  # stop index -> [(pattern index, position)]
        self.grid = {}
        self.routes = {}  # route id -> {"short":..., "long":...}
        self.trip_count = 0
        self.time_count = 0

    # ---------------------------------------------------------------- loading

    def build(self, archive, stops, routes, day):
        """Read the schedule for `day` (and the evening before and early morning after)."""
        index = {}
        for s in stops:
            index[s["id"]] = len(self.stop_ids)
            self.stop_ids.append(s["id"])
            self.stop_names.append(s["name"])
            self.stop_lat.append(s["lat"])
            self.stop_lon.append(s["lon"])
        self.routes = routes
        for i in range(len(self.stop_ids)):
            self.grid.setdefault(self._cell(self.stop_lat[i], self.stop_lon[i]), []).append(i)

        dates = {
            -DAY: services_on(archive, day - datetime.timedelta(days=1)),
            0: services_on(archive, day),
            DAY: services_on(archive, day + datetime.timedelta(days=1)),
        }
        rows = _rows(archive, "trips.txt")
        if rows is None:
            raise PlannerError("no trips")
        cols = _columns(rows, "route_id", "service_id", "trip_id")
        if not cols:
            raise PlannerError("trips.txt has no usable columns")
        trips = {}
        for r in rows:
            try:
                route_id, service_id, trip_id = r[cols[0]].strip(), r[cols[1]].strip(), r[cols[2]].strip()
            except IndexError:
                continue
            offsets = tuple(o for o, active in dates.items() if service_id in active)
            if offsets:
                trips[trip_id] = (route_id, offsets)
            if len(trips) > MAX_TRIPS:
                raise PlannerError("too many trips")
        # headsigns need a second look at the file (kept optional)
        headsigns = {}
        rows = _rows(archive, "trips.txt")
        hcols = _columns(rows, "trip_id", "trip_headsign")
        if hcols:
            for r in rows:
                try:
                    if r[hcols[0]].strip() in trips:
                        headsigns[r[hcols[0]].strip()] = r[hcols[1]].strip()[:60]
                except IndexError:
                    continue

        rows = _rows(archive, "stop_times.txt")
        if rows is None:
            raise PlannerError("no stop_times")
        c = _columns(rows, "trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence")
        if not c:
            raise PlannerError("stop_times.txt has no usable columns")
        by_key = {}
        current, buffer = None, []
        for r in rows:
            try:
                tid = r[c[0]]
            except IndexError:
                continue
            if tid != current:
                self._add_trip(current, buffer, trips, headsigns, index, by_key)
                current, buffer = tid, []
            if tid in trips:
                try:
                    seq = int(r[c[4]])
                except ValueError:
                    continue
                buffer.append((seq, r[c[3]].strip(), _secs(r[c[1]]), _secs(r[c[2]])))
        self._add_trip(current, buffer, trips, headsigns, index, by_key)
        self.patterns = list(by_key.values())
        for p in self.patterns:
            p.trips.sort(key=lambda t: t.dep[0])
        for pi, p in enumerate(self.patterns):
            for pos, stop in enumerate(p.stops):
                self.at_stop.setdefault(stop, []).append((pi, pos))
        self.day = day

    def _add_trip(self, trip_id, buffer, trips, headsigns, index, by_key):
        if trip_id is None or len(buffer) < 2:
            return
        meta = trips.get(trip_id.strip())
        if meta is None:
            return
        route_id, offsets = meta
        buffer.sort(key=lambda x: x[0])
        deps = [b[3] if b[3] is not None else b[2] for b in buffer]
        arrs = [b[2] if b[2] is not None else b[3] for b in buffer]
        stops = [index.get(b[1]) for b in buffer]
        if any(s is None for s in stops):
            keep = [i for i, s in enumerate(stops) if s is not None]
            deps, arrs, stops = [deps[i] for i in keep], [arrs[i] for i in keep], [stops[i] for i in keep]
            if len(stops) < 2:
                return
        filled_d = _fill(deps)
        filled_a = _fill(arrs)
        if filled_d is None or filled_a is None:
            return
        deps, lo, hi = filled_d
        arrs = filled_a[0]
        if filled_a[1] != lo or filled_a[2] != hi:
            arrs = deps
        stops = stops[lo: hi + 1]
        key = (route_id, tuple(stops))
        for offset in offsets:
            first, last = deps[0] + offset, deps[-1] + offset
            if offset == -DAY and last < 0:
                continue  # yesterday's trip, already over before today starts
            if offset == DAY and first > DAY + EARLY_TOMORROW:
                continue
            self.time_count += len(stops)
            if self.time_count > MAX_TIMES:
                raise PlannerError("too many stop times")
            self.trip_count += 1
            pattern = by_key.get(key)
            if pattern is None:
                pattern = by_key[key] = Pattern(route_id, tuple(stops))
            dep = array("i", [t + offset for t in deps])
            arr = dep if arrs is deps else array("i", [t + offset for t in arrs])
            pattern.trips.append(Trip(dep, arr, trip_id.strip(), headsigns.get(trip_id.strip(), "")))

    # ---------------------------------------------------------------- finding stops

    @staticmethod
    def _cell(lat, lon):
        return int(lat // CELL_LAT), int(lon // CELL_LON)

    def near(self, lat, lon, meters):
        """[(stop index, straight-line meters)] within the distance, closest first."""
        cy, cx = self._cell(lat, lon)
        span = int(meters // 500) + 1
        found = []
        for y in range(cy - span, cy + span + 1):
            for x in range(cx - span, cx + span + 1):
                for i in self.grid.get((y, x), ()):
                    d = distance_m(lat, lon, self.stop_lat[i], self.stop_lon[i])
                    if d <= meters:
                        found.append((i, d))
        found.sort(key=lambda p: p[1])
        return found

    @staticmethod
    def walk_seconds(meters):
        return int(meters * WALK_DETOUR / WALK_SPEED)

    # ---------------------------------------------------------------- planning

    def plan(self, origin, destination, start, limit=3, delays=None):
        """Journeys from origin to destination (each (lat, lon)), leaving at `start` seconds
        after midnight of the planner's day. `delays` maps a trip id to how many seconds late it is
        running, so a connection that the delay would break is not suggested. Returns a list of
        journeys, each a list of legs."""
        late = (lambda trip: delays.get(trip.trip_id, 0)) if delays else (lambda trip: 0)
        if self.day is None:
            raise PlannerError("not ready")
        olat, olon = origin
        dlat, dlon = destination
        horizon = start + HORIZON
        access = self.near(olat, olon, ACCESS_METERS)
        egress = dict(self.near(dlat, dlon, ACCESS_METERS))
        journeys = []
        direct = distance_m(olat, olon, dlat, dlon)
        walk_only = None
        if direct <= 1500:
            walk_only = [{"type": "walk", "from": ("place", olat, olon), "to": ("place", dlat, dlon),
                          "seconds": self.walk_seconds(direct), "start": start,
                          "end": start + self.walk_seconds(direct)}]
        if not access or not egress:
            return [walk_only] if walk_only else []

        # a label is (arrival, kind, data, previous label)
        best = {}
        for stop, dist in access:
            arr = start + self.walk_seconds(dist)
            best[stop] = (arr, "access", (stop, dist, start), None)
        marked = set(best)
        best_dest = [None]  # (arrival, stop, label) overall best, to prune
        rounds = []
        for k in range(1, MAX_RIDES + 1):
            if not marked:
                break
            reached = {}  # stops improved by a bus this round
            scan = {}
            for stop in marked:
                for pi, pos in self.at_stop.get(stop, ()):
                    if pi not in scan or pos < scan[pi]:
                        scan[pi] = pos
            frozen = {s: best[s] for s in marked}
            bound = best_dest[0][0] if best_dest[0] else horizon
            for pi, first in scan.items():
                pattern = self.patterns[pi]
                trip, board_pos, board_label, shift = None, None, None, 0
                for pos in range(first, len(pattern.stops)):
                    stop = pattern.stops[pos]
                    if trip is not None:
                        arrival = trip.arr[pos] + shift
                        if arrival < min(best[stop][0] if stop in best else horizon, bound, horizon):
                            label = (arrival, "bus", (pi, trip, board_pos, pos, shift), board_label)
                            best[stop] = label
                            reached[stop] = label
                    held = frozen.get(stop)
                    if held is not None:
                        wait = held[0] + (TRANSFER_SECONDS if held[1] == "bus" else 0)
                        if trip is None or wait < trip.dep[pos] + shift:
                            found = self._earliest(pattern, pos, wait, delays)
                            if found is not None and (trip is not found):
                                trip, board_pos, board_label, shift = found, pos, held, late(found)
            # walking between nearby stops
            walked = {}
            for stop, label in reached.items():
                for other, dist in self.near(self.stop_lat[stop], self.stop_lon[stop], TRANSFER_METERS):
                    if other == stop:
                        continue
                    arrival = label[0] + self.walk_seconds(dist)
                    if arrival < (best[other][0] if other in best else horizon) and arrival < bound:
                        walked[other] = (arrival, "walk", (stop, other, dist), label)
            for stop, label in walked.items():
                if stop not in best or label[0] < best[stop][0]:
                    best[stop] = label
                    reached[stop] = label
            marked = set(reached)
            # can we finish from a stop reached this round?
            round_best = None
            for stop, label in reached.items():
                if stop in egress:
                    total = label[0] + self.walk_seconds(egress[stop])
                    if round_best is None or total < round_best[0]:
                        round_best = (total, stop, label)
            if round_best and (best_dest[0] is None or round_best[0] < best_dest[0][0]):
                best_dest[0] = round_best
                rounds.append(round_best)
        for total, stop, label in rounds:
            journeys.append(self._legs(label, total, stop, egress[stop], (dlat, dlon), (olat, olon), start))
        journeys.sort(key=lambda j: j[-1]["end"])
        out = []
        if walk_only and (not journeys or walk_only[-1]["end"] <= journeys[0][-1]["end"] + 120):
            out.append(walk_only)
        out.extend(journeys)
        return out[:limit]

    def plan_arriving(self, origin, destination, deadline, earliest=0, limit=3, budget=4.0, delays=None):
        """Journeys that get there by `deadline` (seconds after midnight), leaving as late as they
        can. Leaving later never gets you there sooner, so it searches for the latest start time
        that still makes it. `earliest` is the soonest the rider could leave. Gives up refining
        after `budget` seconds and returns the best found so far."""
        if self.day is None:
            raise PlannerError("not ready")
        began = time.monotonic()
        low = max(earliest, deadline - HORIZON + 600)

        def arrives_by(start):
            found = [j for j in self.plan(origin, destination, start, limit=limit, delays=delays) if j[-1]["end"] <= deadline]
            return found

        best = arrives_by(low)
        if not best:
            return []
        high = deadline
        while high - low > 30 and time.monotonic() - began < budget:
            mid = (low + high) // 2
            found = arrives_by(mid)
            if found:
                low, best = mid, found
            else:
                high = mid
        return best

    def _earliest(self, pattern, pos, ready, delays=None):
        """The first trip that leaves stop number `pos` at or after `ready` (counting how late it runs)."""
        trips = pattern.trips
        target = ready - (MAX_DELAY if delays else 0)
        lo, hi = 0, len(trips)
        while lo < hi:
            mid = (lo + hi) // 2
            if trips[mid].dep[pos] < target:
                lo = mid + 1
            else:
                hi = mid
        if delays:
            while lo < len(trips) and trips[lo].dep[pos] + delays.get(trips[lo].trip_id, 0) < ready:
                lo += 1
        return trips[lo] if lo < len(trips) else None

    def _legs(self, label, total, stop, egress_dist, dest, origin, start):
        chain = []
        node = label
        while node is not None:
            chain.append(node)
            node = node[3]
        chain.reverse()
        legs = []
        for arrival, kind, data, _prev in chain:
            if kind == "access":
                stop_i, dist, begin = data
                legs.append({"type": "walk", "from": ("place", origin[0], origin[1]), "to": ("stop", stop_i),
                             "seconds": self.walk_seconds(dist), "start": begin, "end": arrival})
            elif kind == "walk":
                a, b, dist = data
                legs.append({"type": "walk", "from": ("stop", a), "to": ("stop", b),
                             "seconds": self.walk_seconds(dist), "start": arrival - self.walk_seconds(dist), "end": arrival})
            else:
                pi, trip, board, alight, shift = data
                pattern = self.patterns[pi]
                legs.append({"type": "bus", "route_id": pattern.route_id, "trip": trip, "pattern": pattern,
                             "board": board, "alight": alight, "shift": shift,
                             "start": trip.dep[board] + shift, "end": trip.arr[alight] + shift})
        legs.append({"type": "walk", "from": ("stop", stop), "to": ("place", dest[0], dest[1]),
                     "seconds": self.walk_seconds(egress_dist), "start": label[0], "end": total})
        return legs

    # ---------------------------------------------------------------- describing

    def delay_map(self, updates, midnight):
        """How many seconds late each trip in the live trip updates is running (only trips that are
        late, up to MAX_DELAY). A trip's delay is taken from its first listed stop; when the feed
        gives only a time there, it is compared with the schedule. `midnight` is the epoch time of
        the planner's day start."""
        out, needs = {}, {}
        for u in updates:
            trip_id = u.get("trip")
            if not trip_id or not u.get("stops"):
                continue
            first = u["stops"][0]
            if first.get("delay") is not None:
                if first["delay"] > 0:
                    out[trip_id] = min(int(first["delay"]), MAX_DELAY)
            elif first.get("time") is not None:
                needs[trip_id] = (first["stop"], first["time"])
        if needs:
            for pattern in self.patterns:
                for trip in pattern.trips:
                    want = needs.get(trip.trip_id)
                    if want is None:
                        continue
                    try:
                        pos = [self.stop_ids[i] for i in pattern.stops].index(want[0])
                    except ValueError:
                        continue
                    late = want[1] - (midnight + trip.dep[pos])
                    if late > 0:
                        out[trip.trip_id] = min(int(late), MAX_DELAY)
        return out

    def point(self, ref):
        if ref[0] == "stop":
            i = ref[1]
            return {"name": self.stop_names[i], "lat": self.stop_lat[i], "lon": self.stop_lon[i], "stopId": self.stop_ids[i]}
        return {"name": "", "lat": ref[1], "lon": ref[2]}

    def describe(self, journey, midnight, clock_text):
        """A journey as plain data for the page. `midnight` is the epoch time of the day's start,
        `clock_text(epoch)` writes a time such as 2:41 PM."""
        legs = []
        for leg in journey:
            if leg["type"] == "walk":
                a, b = self.point(leg["from"]), self.point(leg["to"])
                legs.append({
                    "type": "walk",
                    "minutes": max(1, round(leg["seconds"] / 60)),
                    "from": a, "to": b,
                    "path": [[a["lat"], a["lon"]], [b["lat"], b["lon"]]],
                    "departs": midnight + leg["start"], "arrives": midnight + leg["end"],
                })
                continue
            pattern, trip = leg["pattern"], leg["trip"]
            info = self.routes.get(leg["route_id"], {})
            stops = pattern.stops[leg["board"]: leg["alight"] + 1]
            legs.append({
                "type": "bus",
                "routeId": leg["route_id"],
                "route": info.get("short") or leg["route_id"],
                "routeName": info.get("long", ""),
                "headsign": trip.headsign,
                "tripId": trip.trip_id,
                "from": self.point(("stop", pattern.stops[leg["board"]])),
                "to": self.point(("stop", pattern.stops[leg["alight"]])),
                "stopCount": len(stops) - 1,
                "path": [[self.stop_lat[i], self.stop_lon[i]] for i in stops],
                "departs": midnight + leg["start"],
                "arrives": midnight + leg["end"],
            })
            if leg.get("shift", 0) >= 60:  # running late: the times above already include it
                legs[-1]["delayMinutes"] = round(leg["shift"] / 60)
                legs[-1]["scheduledDepartsText"] = clock_text(midnight + trip.dep[leg["board"]])
        if len(legs) >= 2 and legs[0]["type"] == "walk" and legs[1]["type"] == "bus":
            # leave just in time for the first bus, not at the moment of asking
            legs[0]["departs"] = legs[1]["departs"] - legs[0]["minutes"] * 60
            legs[0]["arrives"] = legs[1]["departs"]
        walking = sum(l["minutes"] for l in legs if l["type"] == "walk")
        waiting = 0
        for i, leg in enumerate(legs):
            if leg["type"] == "bus" and i > 0:
                waiting += max(0, leg["departs"] - legs[i - 1]["arrives"])
        for leg in legs:
            leg["departsText"] = clock_text(leg["departs"])
            leg["arrivesText"] = clock_text(leg["arrives"])
        return {
            "departs": legs[0]["departs"], "arrives": legs[-1]["arrives"],
            "departsText": legs[0]["departsText"], "arrivesText": legs[-1]["arrivesText"],
            "minutes": max(1, round((legs[-1]["arrives"] - legs[0]["departs"]) / 60)),
            "transfers": max(0, sum(1 for l in legs if l["type"] == "bus") - 1),
            "walkMinutes": walking,
            "waitMinutes": round(waiting / 60),
            "legs": legs,
        }
