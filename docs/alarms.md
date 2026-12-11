# Alarms & reminders

An optional plugin in **Settings → Plugin marketplace → Plugins**. It creates a fresh task at a local
wall-clock time. It is not installed by default.

## Install

Open the plugin market and choose **Install Alarms**, then **Manage alarms**. The same panel is
available as **Settings → Alarms** after installation. Uninstalling pauses every armed alarm but
keeps its settings; reinstall and resume when you want it to run again.

## Schedule types

- **Once** — an exact local date and time. After it fires, the alarm is marked done.
- **Daily** — a local time every day.
- **Weekly** — a weekday and local time every week.

The host timezone is shown in the panel and returned by `GET /v1/alarms`. There is no per-alarm
timezone selector. A recurring occurrence that passes while the daemon is off fires on the next tick
rather than replaying every missed slot.

## What a firing does

The daemon claims the slot in SQLite before creating the task, so a restart or overlapping timer
cannot fire the same occurrence twice. The task starts in a new conversation with the alarm's title,
goal, route and effort. Its result appears in Home like any other task. If the previous task from the
same alarm is still running, that occurrence is skipped and the reason is shown on the alarm.

An alarm never reopens an old conversation and never injects a previous answer as instructions. The
scheduled goal is the request; any literature review should still cite its sources.

## API

```sh
curl -X PUT http://127.0.0.1:7420/v1/market/alarms \
  -H 'content-type: application/json' -d '{"installed":true}'

curl -X POST http://127.0.0.1:7420/v1/alarms \
  -H 'content-type: application/json' \
  -d '{"title":"Weekly literature review","goal":"Summarize the past week of single-cell papers.","cadence":"weekly","weekday":1,"at":"10:00","route":"explore","effort":"standard"}'
```

`GET /v1/alarms` lists schedules. `POST /v1/alarms/:id/pause`, `/resume` and `/delete` manage them.
Creating and changing alarms needs a full-scope device; reading needs a standard device.
