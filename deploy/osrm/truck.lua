-- A truck profile for OSRM: OSRM's own car profile with the size, weight and
-- access rules of a five-axle tractor and 53-foot trailer (the truck
-- src/routing/router.ts describes to the other routers). OSRM ships none.
--
-- Put it beside OSRM's car.lua and give it to osrm-extract with -p. The truck is
-- fixed when the map is built, and hazardous freight is not known here:
-- docs/operations/routing.md.

local car = require('car')

local truck = {}
for name, value in pairs(car) do truck[name] = value end

local access = { 'hgv', 'motor_vehicle', 'vehicle', 'access' }

function truck.setup()
  local profile = car.setup()
  profile.vehicle_height = 4.11      -- metres: 13'6"
  profile.vehicle_width = 2.59       -- 8'6", under a sign that says so
  profile.vehicle_length = 21.64     -- 71'
  profile.vehicle_weight = 36280     -- kilograms: 80,000 lb, under a sign that says so
  profile.vehicle_axle_load = 9070   -- 20,000 lb
  profile.vehicle_max_speed = 105    -- km/h: 65 mph
  -- Signs for trucks (hgv=no, hgv=designated) win over those for every vehicle.
  profile.access_tags_hierarchy = Sequence(access)
  profile.restrictions = Sequence { 'hgv', 'motor_vehicle', 'vehicle' }
  -- "No trucks, except deliveries here": passable at the ends of a route only.
  profile.restricted_access_tag_list['local'] = true
  -- A tractor-trailer turns, and gets off a small road, more slowly than a car.
  profile.turn_penalty = 12
  profile.properties.u_turn_penalty = 600
  profile.side_road_multiplier = 0.6
  return profile
end

-- Newer versions of OSRM look only at nodes with one of these tags.
if car.tag_filters then
  truck.tag_filters = {}
  for run, filter in pairs(car.tag_filters) do truck.tag_filters[run] = filter end
  truck.tag_filters[car.process_node] = { any = { 'barrier', 'highway', table.unpack(access) } }
end

return truck
