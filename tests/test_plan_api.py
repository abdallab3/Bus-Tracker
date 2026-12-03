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


if __name__ == "__main__":
    unittest.main()
