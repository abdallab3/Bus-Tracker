import datetime
import io
import unittest
import zipfile

from app.planner import Planner, services_on

DAY = datetime.date(2026, 11, 30)  # a Monday
H = 3600


def hms(secs):
    return "%d:%02d:%02d" % (secs // 3600, secs % 3600 // 60, secs % 60)


def make_zip(trips, stop_times, extra=None):
    files = {
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                        "WK,1,1,1,1,1,0,0,20260101,20261231\nSAT,0,0,0,0,0,1,0,20260101,20261231\n",
        "calendar_dates.txt": "service_id,date,exception_type\n",
        "trips.txt": "route_id,service_id,trip_id,trip_headsign\n" + "".join(f"{r},{s},{t},{h}\n" for r, s, t, h in trips),
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                          + "".join(f"{t},{hms(a)},{hms(d)},{s},{n}\n" for t, a, d, s, n in stop_times),
    }
    files.update(extra or {})
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    buf.seek(0)
    return zipfile.ZipFile(buf)


STOPS = [
    {"id": "A", "name": "Alpha", "lat": 43.700, "lon": -79.400},
    {"id": "B", "name": "Bravo", "lat": 43.700, "lon": -79.390},
    {"id": "C", "name": "Charlie", "lat": 43.700, "lon": -79.380},
    {"id": "B2", "name": "Bravo North", "lat": 43.7009, "lon": -79.390},  # 100 m from B
    {"id": "D", "name": "Delta", "lat": 43.720, "lon": -79.390},
    {"id": "Z", "name": "Far away", "lat": 43.800, "lon": -79.200},
]
ROUTES = {"R1": {"short": "1", "long": "East"}, "R2": {"short": "2", "long": "North"}, "R3": {"short": "3", "long": "Late"}}


def schedule():
    trips, times = [], []
    for i in range(6):  # route 1 every 10 minutes from 8:00
        t0 = 8 * H + i * 600
        trips.append(("R1", "WK", f"r1-{i}", "Charlie"))
        times += [(f"r1-{i}", t0, t0, "A", 1), (f"r1-{i}", t0 + 300, t0 + 300, "B", 2), (f"r1-{i}", t0 + 600, t0 + 600, "C", 3)]
    for i in range(4):  # route 2 from Bravo North to Delta every 20 minutes from 8:12
        t0 = 8 * H + 720 + i * 1200
        trips.append(("R2", "WK", f"r2-{i}", "Delta"))
        times += [(f"r2-{i}", t0, t0, "B2", 1), (f"r2-{i}", t0 + 780, t0 + 780, "D", 2)]
    # a late trip that belongs to yesterday's service day and runs past midnight (25:10 is 1:10 am)
    trips.append(("R3", "WK", "late", "Charlie"))
    times += [("late", 25 * H + 600, 25 * H + 600, "A", 1), ("late", 25 * H + 1200, 25 * H + 1200, "C", 2)]
    return make_zip(trips, times)


def built(day=DAY):
    p = Planner()
    p.build(schedule(), STOPS, ROUTES, day)
    return p


def routes_of(journey):
    return [l["route_id"] for l in journey if l["type"] == "bus"]


class Services(unittest.TestCase):
    def test_weekday_and_saturday(self):
        z = schedule()
        self.assertEqual(services_on(z, DAY), {"WK"})
        self.assertEqual(services_on(z, datetime.date(2026, 12, 5)), {"SAT"})


class Planning(unittest.TestCase):
    def test_direct_ride(self):
        p = built()
        near_a, near_c = (43.7001, -79.4001), (43.7001, -79.3801)
        j = p.plan(near_a, near_c, 7 * H + 55 * 60)[0]
        self.assertEqual(routes_of(j), ["R1"])
        bus = [l for l in j if l["type"] == "bus"][0]
        self.assertEqual(bus["start"], 8 * H)
        self.assertEqual(bus["end"], 8 * H + 600)
        self.assertEqual([l["type"] for l in j], ["walk", "bus", "walk"])

    def test_waits_for_the_next_bus(self):
        p = built()
        j = p.plan((43.7001, -79.4001), (43.7001, -79.3801), 8 * H + 5 * 60)[0]
        bus = [l for l in j if l["type"] == "bus"][0]
        self.assertEqual(bus["start"], 8 * H + 600)

    def test_transfer_with_a_short_walk(self):
        p = built()
        j = p.plan((43.7001, -79.4001), (43.7201, -79.3901), 7 * H + 55 * 60)[0]
        self.assertEqual(routes_of(j), ["R1", "R2"])
        types = [l["type"] for l in j]
        self.assertEqual(types, ["walk", "bus", "walk", "bus", "walk"])
        self.assertEqual(j[3]["start"], 8 * H + 720)  # the 8:12 bus from Bravo North
        self.assertEqual(j[-1]["end"] - j[3]["end"] < 200, True)

    def test_nothing_reachable(self):
        p = built()
        self.assertEqual(p.plan((43.7001, -79.4001), (43.8001, -79.2001), 8 * H), [])

    def test_no_service_late_at_night_but_the_after_midnight_trip_is_found(self):
        p = built()
        j = p.plan((43.7001, -79.4001), (43.7001, -79.3801), 25 * H)[0]
        self.assertEqual(routes_of(j), ["R3"])

    def test_after_the_last_bus_there_is_no_journey(self):
        p = built()
        self.assertEqual(p.plan((43.7001, -79.4001), (43.7201, -79.3901), 12 * H), [])

    def test_short_trips_can_just_be_walked(self):
        p = built()
        j = p.plan((43.7000, -79.4000), (43.7000, -79.3950), 8 * H)
        self.assertEqual(j[0][0]["type"], "walk")
        self.assertEqual(len(j[0]), 1)

    def test_describe(self):
        p = built()
        j = p.plan((43.7001, -79.4001), (43.7201, -79.3901), 7 * H + 55 * 60)[0]
        out = p.describe(j, 1_000_000, lambda t: "T%d" % (t - 1_000_000))
        self.assertEqual(out["transfers"], 1)
        bus = [l for l in out["legs"] if l["type"] == "bus"][0]
        self.assertEqual((bus["route"], bus["routeName"], bus["headsign"]), ("1", "East", "Charlie"))
        self.assertEqual(bus["from"]["name"], "Alpha")
        self.assertEqual(len(bus["path"]), 2)
        self.assertEqual(out["arrives"], 1_000_000 + j[-1]["end"])


class LateBuses(unittest.TestCase):
    A, D = (43.7001, -79.4001), (43.7201, -79.3901)

    def test_a_delay_that_breaks_a_connection_changes_the_trip(self):
        p = built()
        on_time = p.plan(self.A, self.D, 7 * H + 55 * 60)[0]
        self.assertEqual(on_time[-1]["start"], 8 * H + 25 * 60)  # 8:25 as scheduled
        late = p.plan(self.A, self.D, 7 * H + 55 * 60, delays={"r1-0": 600, "r1-1": 600, "r1-2": 600})[0]
        # every route 1 bus that could reach the 8:12 transfer is now late, so the 8:32 route 2 bus is used
        self.assertGreaterEqual(late[-1]["start"], 8 * H + 45 * 60)

    def test_a_late_bus_shows_its_new_time_and_the_delay(self):
        p = built()
        j = p.plan(self.A, self.D, 7 * H + 55 * 60, delays={"r2-0": 300})[0]
        out = p.describe(j, 0, lambda t: "%d:%02d" % (t // H, t % H // 60))
        second = [l for l in out["legs"] if l["type"] == "bus"][1]
        self.assertEqual((second["departsText"], second["delayMinutes"], second["scheduledDepartsText"]), ("8:17", 5, "8:12"))
        self.assertEqual(second["arrivesText"], "8:30")

    def test_walking_and_waiting_are_totalled(self):
        p = built()
        out = p.describe(p.plan(self.A, self.D, 7 * H + 55 * 60)[0], 0, lambda t: "x")
        walk = sum(l["minutes"] for l in out["legs"] if l["type"] == "walk")
        self.assertEqual(out["walkMinutes"], walk)
        # route 1 gets off at Bravo at 8:05 and the route 2 bus leaves at 8:12: 7 minutes of waiting
        # (less the short walk between the two stops)
        self.assertGreaterEqual(out["waitMinutes"], 4)
        self.assertLessEqual(out["waitMinutes"], 7)

    def test_a_bus_that_is_not_late_has_no_delay_field(self):
        p = built()
        out = p.describe(p.plan(self.A, self.D, 7 * H + 55 * 60)[0], 0, lambda t: "x")
        self.assertTrue(all("delayMinutes" not in l for l in out["legs"]))

    def test_delay_map_takes_late_trips_only(self):
        p = built()
        midnight = 1_000_000
        updates = [
            {"trip": "r1-0", "stops": [{"stop": "A", "delay": 120, "time": None}]},
            {"trip": "r1-1", "stops": [{"stop": "A", "delay": 0, "time": None}]},
            {"trip": "r1-2", "stops": [{"stop": "A", "delay": -90, "time": None}]},
            {"trip": "r1-3", "stops": [{"stop": "A", "delay": 99999, "time": None}]},
            # only a time: r2-0 leaves Bravo North at 8:12, here predicted at 8:15
            {"trip": "r2-0", "stops": [{"stop": "B2", "delay": None, "time": midnight + 8 * H + 15 * 60}]},
        ]
        self.assertEqual(p.delay_map(updates, midnight), {"r1-0": 120, "r1-3": 1800, "r2-0": 180})


class Loading(unittest.TestCase):
    def test_blank_times_are_filled_in(self):
        trips = [("R1", "WK", "t", "x")]
        z = make_zip(trips, [("t", 8 * H, 8 * H, "A", 1), ("t", 0, 0, "B", 2), ("t", 8 * H + 600, 8 * H + 600, "C", 3)])
        text = z.read("stop_times.txt").decode().replace("0:00:00", "")
        z2 = make_zip(trips, [], {"stop_times.txt": text})
        p = Planner()
        p.build(z2, STOPS, ROUTES, DAY)
        self.assertEqual(list(p.patterns[0].trips[0].dep), [8 * H, 8 * H + 300, 8 * H + 600])


if __name__ == "__main__":
    unittest.main()
