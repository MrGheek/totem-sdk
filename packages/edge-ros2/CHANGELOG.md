# Changelog

## [0.3.0] — 2026-11-30

RFC-026 — ROS 2 action semantics and the governed Nav2 profile.

### Added

- `Ros2ActionClient`, `Ros2ActionGoal`, `Ros2ActionFeedback`, `Ros2ActionResult`
  and `Ros2ActionStatus`, plus the optional `createActionClient` on
  `Ros2TransportPort`. Transports without it keep serving topics and services.
- Gateway action methods: `sendAction` (durable caller-supplied goal id),
  `getFeedback`, `getResult`, `cancelAction`, `attachAction`. Action clients are
  cached per action/type and destroyed on `stop()`.
- `@totemsdk/edge-ros2/governed`:
  - registered destinations (`DestinationMeta` / `Nav2Destination`), geofences
    and digest-bound waypoint plans (`createWaypointPlan`, `nav2PlanDigest`);
  - `createNav2Definitions` with `nav:navigateToPose`, `nav:followWaypoints`,
    `nav:cancelGoal` and `nav:readPose`;
  - RFC-023 physical effects (speed, duration, envelope) via `deriveNav2Effects`;
  - speed/duration/geofence interlocks and a Nav2 error taxonomy;
  - `createNav2Profile` for `@totemsdk/act-core` profile conformance;
  - `runNav2Conformance` harness (acceptance, cancel, attach, safe state);
  - `Nav2Codec` port with `createJsonNav2Codec()` as the reference codec.
- Async lifecycle mapping: a goal is `accepted`, feedback is `running`,
  `succeeded` is `confirmed` only after TF shows the robot inside the arrival
  tolerance, and `aborted`/`canceled` are `failed`. Reconnects `attach` to the
  same goal id; the adapter never re-sends a goal.
- Safe state is stop: cancel the goal and publish a zero `geometry_msgs/Twist`
  on `/cmd_vel` (configurable).

### Changed

- `@totemsdk/edge-ros2` now depends on `@totemsdk/act-core` and
  `@totemsdk/agent-policy` for the governed profile.
