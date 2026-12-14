import datetime
import io
import unittest
import zipfile
from zoneinfo import ZoneInfo

from app.config import Settings
from app.main import create_app
from app.static_data import StaticStore
from app.systems import Registry, System
from tests.test_planner import H, ROUTES, STOPS, schedule

TZ = ZoneInfo("America/Toronto")
NOW = datetime.datetime(2026, 11, 30, 7, 55, tzinfo=TZ).timestamp()


def schedule_bytes():
    source = schedule()
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name in source.namelist():
            z.writestr(name, source.read(name))
        z.writestr("stops.txt", "stop_id,stop_name,stop_lat,stop_lon\n" + "".join(
            "%s,%s,%s,%s\n" % (s["id"], s["name"], s["lat"], s["lon"]) for s in STOPS))
        z.writestr("routes.txt", "route_id,route_short_name,route_long_name\n" + "".join(
            "%s,%s,%s\n" % (k, v["short"], v["long"]) for k, v in ROUTES.items()))
    return buf.getvalue()


class Response:
    status_code = 200

    def __init__(self, body):
        self.body = body

    def iter_content(self, n):
        yield self.body

    def close(self):
        pass


class Session:
    def get(self, *a, **k):
        return Response(schedule_bytes())


def client(feed_url="http://x/schedule.zip", planner=True):
    settings = Settings(planner_enabled=planner, rate_limit_plan=3)
    system = System("t", "T", "", (43.70, -79.39), 12, feed_url="http://x/vp", stops_url=feed_url, available=True)
    reg = Registry(settings, [system], clock=lambda: NOW)
    reg._feeds["t"] = type("F", (), {"mode": "live"})()
    reg._statics["t"] = StaticStore(feed_url, settings, session=Session(), clock=lambda: NOW, background=False)
    return create_app(settings, registry=reg, clock=lambda: NOW).test_client()


URL = "/api/plan?system=t&flat=43.7001&flon=-79.4001&tlat=43.7201&tlon=-79.3901"


class PlanApi(unittest.TestCase):
    def test_plans_a_trip_with_a_transfer(self):
        c = client()
        data = c.get(URL).get_json()
        self.assertEqual(data["state"], "ok")
        j = data["journeys"][0]
        self.assertEqual(j["transfers"], 1)
        buses = [l for l in j["legs"] if l["type"] == "bus"]
        self.assertEqual([b["route"] for b in buses], ["1", "2"])
        self.assertEqual(buses[0]["departsText"], "8:00 AM")
        self.assertEqual(j["legs"][0]["departsText"], "7:59 AM")  # leave just in time (a 1 minute walk) for the 8:00 bus
        self.assertEqual(buses[1]["arrivesText"], "8:25 AM")

    def test_bad_input(self):
        c = client()
        self.assertEqual(c.get("/api/plan?system=t&flat=x&flon=1&tlat=1&tlon=1").status_code, 400)
        self.assertEqual(c.get("/api/plan?system=t&flat=99&flon=1&tlat=1&tlon=1").status_code, 400)

    def test_far_away_places_are_outside(self):
        data = client().get("/api/plan?system=t&flat=43.7&flon=-79.4&tlat=45.5&tlon=-73.5").get_json()
        self.assertEqual(data["state"], "outside")

    def test_planner_off(self):
        self.assertEqual(client(planner=False).get(URL).get_json()["state"], "off")

    def test_rate_limited(self):
        c = client()
        codes = [c.get(URL).status_code for _ in range(4)]
        self.assertEqual(codes, [200, 200, 200, 429])


class PlanTimes(unittest.TestCase):
    """Leave at and Arrive by. NOW is Monday 30 Nov 7:55 am; the test schedule runs on weekdays."""

    def test_leave_at_a_later_time_today(self):
        data = client().get(URL + "&mode=depart&time=08:30").get_json()
        # route 1 runs only until 8:50, so leaving at 8:30 catches the 8:30 or 8:40 bus
        self.assertEqual(data["state"], "ok")
        self.assertEqual(data["mode"], "depart")
        self.assertGreaterEqual(data["journeys"][0]["legs"][1]["departs"], datetime.datetime(2026, 11, 30, 8, 30, tzinfo=TZ).timestamp())

    def test_leave_at_on_another_day_builds_that_days_schedule(self):
        c = client()
        data = c.get(URL + "&mode=depart&date=2026-12-01&time=07:55").get_json()  # Tuesday, also a weekday
        self.assertEqual(data["state"], "ok")
        self.assertEqual(data["journeys"][0]["legs"][1]["departsText"], "8:00 AM")
        self.assertEqual(data["journeys"][0]["legs"][1]["departs"], datetime.datetime(2026, 12, 1, 8, 0, tzinfo=TZ).timestamp())

    def test_a_day_with_no_service_has_no_trips(self):
        data = client().get(URL + "&mode=depart&date=2026-12-06&time=08:00").get_json()  # Sunday
        self.assertEqual((data["state"], data["journeys"]), ("ok", []))

    def test_arrive_by_leaves_as_late_as_possible(self):
        data = client().get(URL + "&mode=arrive&time=08:40").get_json()
        j = data["journeys"][0]
        self.assertEqual(data["state"], "ok")
        self.assertLessEqual(j["legs"][-1]["arrives"], datetime.datetime(2026, 11, 30, 8, 40, tzinfo=TZ).timestamp())
        buses = [l for l in j["legs"] if l["type"] == "bus"]
        self.assertEqual([b["route"] for b in buses], ["1", "2"])
        # the 8:12 route 2 bus arrives at 8:25; the next one (8:32) would arrive at 8:45, too late
        self.assertEqual(buses[1]["arrivesText"], "8:25 AM")
        self.assertEqual(buses[0]["departsText"], "8:00 AM")

    def test_arrive_by_too_early_finds_nothing(self):
        data = client().get(URL + "&mode=arrive&time=08:05").get_json()
        self.assertEqual((data["state"], data["journeys"]), ("ok", []))

    def test_a_time_that_has_passed(self):
        data = client().get(URL + "&mode=depart&time=06:00").get_json()
        self.assertEqual((data["state"], data["journeys"]), ("past", []))

    def test_bad_times(self):
        c = client()
        for q in ("&mode=arrive", "&mode=soon&time=08:00", "&time=25:00", "&time=abc", "&date=2026-12-01",
                  "&time=08:00&date=2027-06-01", "&time=08:00&date=2026-11-29"):
            self.assertEqual(c.get(URL + q).status_code, 400, q)
            c = client()  # a fresh client each time, since the plan rate limit is tiny here


if __name__ == "__main__":
    unittest.main()
