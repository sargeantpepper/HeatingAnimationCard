# House Heating Card

An animated cutaway of your house for Home Assistant, for a boiler switched by one relay with a TRV in each room.

![Preview](preview.png)

- While the boiler is on, hot water runs to the rooms that want heat, their radiators and rooms glow, and the return runs back.
- Each room shows its current and target temperature. Tap a room, the boiler or the run time for details.
- Works on phones and with light and dark themes. The animation stops when off screen or when the device asks for reduced motion.

The flow is worked out from the relay and the TRVs. It is not measured.

## Install

**HACS:** three-dot menu > Custom repositories > add `https://github.com/sargeantpepper/HeatingAnimationCard` with type **Dashboard**, then download it and refresh the browser.

**By hand:** copy `house-heating-card.js` to `/config/www/`, add `/local/house-heating-card.js?v=1.1.0` as a JavaScript module resource, then hard-refresh.

## Set up

Add **House Heating Card** to a dashboard. It finds the boiler relay and TRVs and guesses the floors from the room names. Check them in the editor. The order of the rooms is the order they are drawn, left to right.

```yaml
type: custom:house-heating-card
boiler: switch.boiler_relay
runtime: sensor.boiler_run_time_today
upstairs:
  - climate.master_bedroom_trv
  - climate.bathroom_trv
downstairs:
  - climate.living_room_trv
  - climate.kitchen_trv
```

## Options

| Option | Default | What it does |
|---|---|---|
| `boiler` | found by name | Boiler relay (`switch` or `input_boolean`) |
| `upstairs`, `downstairs` | guessed from names | TRVs on each floor, left to right |
| `boiler_in_loft` | `true` | Draw the boiler in the loft; `false` draws it below the house |
| `runtime` | | Run-time sensor for the pill (h, min, s or d) |
| `runtime_label` | `Today` | Text before the run time |
| `title` | `Heating` | Small title |
| `names` | | Names per entity (YAML only) |
| `strip_suffix` | `" TRV"` | Removed from the end of names |
| `flow_temp`, `return_temp` | | Temperature sensors shown in the key |
| `start_delta` | `0.5` | Degrees below target at which the boiler starts |
| `stop_delta` | `0` | Degrees above target at which a room is satisfied |
| `min_off_minutes` | `5` | The boiler's minimum off time |
| `use_hvac_action` | `true` | Treat a TRV that reports `heating` as wanting heat |
| `animate` | `true` | Turn the animation on or off |
| `background_opacity` | `100` | Card background opacity, 0 to 100 |
| `glass_background` | `false` | Frosted glass effect |
| `card_background` | | Background colour, e.g. `#483d51` |

Set `start_delta`, `stop_delta`, `min_off_minutes` and `use_hvac_action` to match your boiler automation. The card only displays; it never controls the heating.
