# Bus Tracker

A web app that shows where buses are right now. Buses come from a transit agency's public live
feed. Riders can also choose to share their phone's location, which shows where their bus is on
routes the agency does not cover.

With no agency connected the app runs in **demo mode** with simulated buses, clearly labeled on
the page, so there is always something to see.

## How it works

1. **The agency's feed.** Most transit agencies publish live bus positions in a standard format
   called GTFS-Realtime (the vehicle positions feed). The app reads that feed, at most once every
   10 seconds however many people are watching, and shows each bus on the map with its route.
   Positions older than 5 minutes are hidden.
2. **Riders sharing.** A rider taps **Share my bus**, picks their route and agrees to share. Their
   phone sends its location every 5 seconds while the page is open. Riders on the same route who
   are close together are combined into one bus.
3. **Merging.** A rider on a bus the agency already reports does not add a second dot. They
   count as a confirmation on that bus.
4. **Choosing buses.** The **Find a bus** box searches routes and bus numbers. Picking one adds it
   as a tag, and the map shows only the tagged buses. Add as many as you like, remove a tag with
   its x, or choose **Show all buses**. Your tags are remembered in your own browser.
   Each chosen route also draws its line on the map, in its own color. The same color
   appears on the tag and as a ring around that route's buses.

5. **Light refreshes.** The page asks only for the buses it needs: the routes you chose, the area
   around you, or what is on screen. Answers are compressed, so a phone downloads far less.
6. **Choosing a transit system.** The first time, the app asks which system to show (TTC,
   MiWay and so on) and then shows only that system's buses. The **system button** at the top
   changes it. Systems with no public live feed yet are listed greyed out, with the reason.
7. **Buses and Stops buttons.** Each turns its layer on or off. With both on you see stops and
   buses together. Stops appear once you zoom in close, and come from the agency's schedule
   file (GTFS), which is downloaded in the background the first time it is needed.
8. **Near me.** Use your location, or pick a spot on the map, and the map shows only buses
   within 0.5, 1 or 2 km, closest first. Your location stays in your browser. You can also type
   an address and press Search: the server asks an address service (OpenStreetMap's Nominatim by
   default, at most one request a second, results kept for a day, never your email or location).
9. **Stops for chosen routes.** With routes chosen, the Stops button shows only the stops those
   routes serve (read from the schedule file, so it can take a moment after the first start).
10. **Next buses and alerts.** Tapping a stop lists the next buses due there (from the agency's
    trip updates feed). A red badge shows current service alerts, with the ones on your chosen
    routes first. Both appear only for systems that have those feeds.
11. **Favorites.** Save routes and stops with the star button in their details. They are kept in
    your browser, separately for each transit system, and listed under **Favorites**.

12. **Directions.** Type where you are and where you want to go (or use your location, or tap the
    map). The app lists the fastest bus trips, up to 2 transfers, with walking at each
    end. Each option shows the buses to take, when to board and arrive, and how late a bus is
    running if the agency reports it. The chosen trip is drawn on the map: each bus in its own
    color, walking dotted. Choose Leave now, Leave at or Arrive by (any day up to two weeks ahead);
    Arrive by finds the latest trip that still gets you there in time. It uses the agency's
    schedule (GTFS), kept in compact form in memory for today, plus one other day at a time when
    you plan ahead. Set `TRIP_PLANNER=off` to turn it off, and `TIMEZONE` if the agency is not in
    Toronto time.

## Privacy and safety

- Sharing is opt-in, and it stops when the rider taps Stop, closes the page, or goes quiet for
  two minutes.
- Other people see a bus, never a rider. Nothing that identifies a person is sent to the map.
- A rider who is standing still is not shown, so nobody appears on the map from home or from a
  bus stop. The dot appears once the bus has moved about 50 meters.
- Everything about riders is kept in memory only and forgotten within minutes. No accounts, no
  history, nothing written to disk.
- Positions are checked: bad coordinates, positions vaguer than 100 meters, and jumps faster
  than a bus can travel are refused. Each visitor is rate limited.

## Connect a transit agency

Set these in your host's environment variables (Render: service, Environment). Only `FEED_URL` is required.

| Variable | What it does | Example |
| --- | --- | --- |
| `FEED_URL` | The agency's GTFS-Realtime vehicle positions address | `https://example.org/gtfs-rt/vehicle-positions` |
| `FEED_HEADERS` | Extra headers some agencies need, such as an API key, as JSON | `{"x-api-key": "YOUR_KEY"}` |
| `AGENCY_NAME` | Shown in the page header | `Metro Transit` |
| `MAP_CENTER` | Where the map opens, `latitude,longitude` | `41.88,-87.63` |
| `MAP_ZOOM` | How close the map opens (2 to 18) | `12` |
| `FEED_REFRESH_SECONDS` | Longest the app waits between feed requests (5 or more) | `10` |
| `TRUSTED_PROXY_HOPS` | How many proxies sit in front of the app, so each visitor is rate limited on their own address (default 1) | `2` |
| `CLIENT_IP_HEADER` | A header your host sets to the visitor's address, if it has one. Used instead of the proxy count | `True-Client-IP` |
| `TRIP_PLANNER`, `TIMEZONE` | Turn trip planning off, and the agency's time zone (default `America/Toronto`) | `off`, `America/Vancouver` |
| `GEOCODER_URL`, `GEOCODER_USER_AGENT` | The address search service and the name the app gives it (defaults suit OpenStreetMap's) | |
| `TILE_URL`, `TILE_ATTRIBUTION` | The map picture provider (defaults to OpenStreetMap) | |

### Transit systems

TTC, MiWay and YRT are built in. Brampton Transit and GO Transit are listed but need a live feed
address first (GO needs a Metrolinx key, and no public
Brampton feed was found). Once you have one, add it without changing any code, using the
system's name in capitals (YRT is shown as the example; it already has its addresses built in):

| Variable | What it does |
| --- | --- |
| `SYSTEM_YRT_FEED_URL` | Makes YRT available with this vehicle positions address |
| `SYSTEM_YRT_STOPS_URL` | The schedule zip (GTFS), for stops and route names |
| `SYSTEM_YRT_FEED_HEADERS` | Headers such as an API key, as JSON |
| `SYSTEM_YRT_TRIPS_URL` | Trip updates address, for next arrivals at a stop |
| `SYSTEM_YRT_ALERTS_URL` | Service alerts address |

The same three work for `BRAMPTON` and `GO`, and can replace the TTC and MiWay addresses
(`SYSTEM_TTC_FEED_URL`, and so on). Set `BUILTIN_SYSTEMS=off` to use only `FEED_URL`.

Some agencies put the key in the address (`...?key=YOUR_KEY`) and some in a header. Put it in
whichever place the agency's instructions say. Find your agency's feed on its developer page, or
in the Mobility Database or Transitland directories.

The default map pictures come from OpenStreetMap's free tile server, which is meant for light
use. Before many people use the app, switch `TILE_URL` to a tile provider you have an account with.

## Run it on your computer

```
pip install -r requirements-dev.txt
python -m app.main            # then open http://127.0.0.1:8000
python -m unittest discover -s tests -t .
```

Tests build their own sample feeds, so they never touch a real agency.

## Deploy on Render (free)

1. Sign up at render.com with GitHub (no card needed for the free plan).
2. Choose **New, Blueprint**, and pick this repository. Render reads `render.yaml`, which sets
   the start command, the `/health` check and the TTC feed variables.
3. Click **Apply**. When the deploy finishes, the site address is shown on the service page.

The free plan sleeps after 15 minutes without visitors and takes about a minute to wake up.
Rider locations are forgotten when it sleeps. Open the page once before a demo.

To change the agency or the map, edit the variables in `render.yaml` or in the service's
**Environment** tab. The same app also runs on Railway (`railway.json` is kept for that).

Every push to the main branch redeploys the site. Keep the app at **one worker**: rider
locations and rate limits are kept in memory, so more workers would each have their own copy.

## What it cannot do yet

- **Sharing with the screen off.** A web page can only read location while it is open on the
  screen. The page asks the phone to keep the screen on, but background sharing needs a phone
  app downloaded from an app store, which is a separate project. The server would stay the same.
- **Route lines depend on the schedule file.** Lines come from its shapes. If an agency leaves
  them out, the route is still tagged but no line is drawn. Only the most used path in each
  direction is shown.
- **Trips use the schedule.** Trip plans only start now (not a later time), and a late bus does not
  change which connections are suggested, it is only shown on the bus.
- **Checking a rider is on the right bus.** Today the app checks that a rider is moving at bus
  speed, not that they are on the route's path.
- **Arrival times need a trip updates feed.** TTC has one built in. Other systems show "not
  available" until a `..._TRIPS_URL` is set.

The earlier Website Navigator is still in the repository history (commit `393a1db`).
