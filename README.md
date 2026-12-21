![Wirelogic Radar Calibration](custom_components/radar_calibration/brand/logo.png)

# Radar Calibration

Tune LD2410 move and still thresholds in Home Assistant. The ESPHome package records peaks, detections and elapsed time on the board. The sidebar panel shows all nine ranges and lets you review changes before writing them.

## Install the panel

1. In Home Assistant 2026.11 or later, open **Settings > Marketplace > Add from link**. With standalone HACS, open **HACS > ⋮ > Custom repositories** instead.
2. Enter `https://github.com/gevorgmansuryan/esphome-tools` and choose **Integration** if prompted. Install **Radar Calibration**. Restart Home Assistant if prompted.
3. In **Settings > Devices & services > Add integration**, search for **Radar Calibration** and confirm. Refresh the browser if the sidebar was already open.
4. Open **Radar Calibration** in the sidebar and choose a board. Switching boards leaves any sampling session running on the original device.

The panel requires Home Assistant 2026.3 or later. It uses Home Assistant's ESPHome integration and the signed-in user's existing permissions. It needs no dashboard resource, YAML panel entry or device prefix.

## Set up a board

Add the [manual package](packages/ld2410/manual-calibration.yaml) to an ESPHome device with the native API enabled. Replace the example UART pins with your own. The package defines the LD2410 component and its UART, so remove any duplicate declarations for this radar. It disables serial logging to keep the UART free.

```yaml
packages:
  radar:
    url: https://github.com/gevorgmansuryan/esphome-tools
    ref: main
    files:
      - path: packages/ld2410/manual-calibration.yaml
        vars:
          tx_pin: GPIO21
          rx_pin: GPIO20
          default_move_margin: 2
          default_still_margin: 1
          g0_move: 50
          g1_move: 50
          g0_still: 0
          g1_still: 0
      # Optional for supported LD2410B/C firmware
      # - path: packages/ld2410/automatic-calibration.yaml
```

Flash the board and add it to Home Assistant through ESPHome. Repeat for each board. For reproducible builds, replace `main` with a published Git revision containing both packages.

Only devices with the current manual package appear. Discovery uses the original ESPHome entity names grouped by device. Renaming a board or its entity IDs in Home Assistant is fine. Keep **Calibration Session**, **Calibration Detections**, **Calibration Zone Mask**, **Engineering Mode**, **Start Calibration**, **Stop Calibration**, **Reset Peaks** and **Apply Config** enabled. A plain LD2410 or an older package without these controls stays out of the list. Updating the panel does not flash the boards.

The **Engineering** indicator shows the radar's current mode. Each Move and Still bar shows the current reading beside a white circle. The signed number inside the circle shows the change since the previous reading. The red bar runs from zero to the highest measured value.

## Manual calibration

1. Empty the detection area. Press **Start** to clear the previous sample and turn Engineering on. The button changes to **Stop** with a timer inside it. The controller collects all 18 energy readings from each valid engineering frame and updates Home Assistant once a second. Recording continues without a time limit, even with the dashboard closed. Engineering mode confirms Start and Stop. The timer ticks locally between reports. If reports are delayed, the panel shows the age of the last sample. Only the board supplies frame counts, peaks and detections.
2. Press **Stop** or switch Engineering off manually. The button returns to **Start** and clears its timer. Peaks, detections and suggested settings stay available for review and **Apply** until the next Start.
3. Compare the white **Saved** markers with the yellow **Suggested** markers after stopping. Each suggestion uses the measured peak plus the margin, capped at 100, unless a fixed default applies. Higher thresholds reduce sensitivity.
4. Open settings for the shared Move and Still margins. Tap a zone to edit its individual margins or drag a **Suggested** slider. Press Enter or leave the field to save. Escape cancels the edit. Clear a zone margin to restore its shared margin or fixed default (F50 or F0).
5. Check the ranges to include in **Apply**. The **Zone** header checkbox selects or clears all nine. Each row covers both **Move Energy** and **Still Energy**. Unchecked rows keep reporting measurements. All rows are selected by default and the controller saves your selection.
6. Review the proposed changes and confirm **Apply**. The controller only writes changed thresholds in the checked rows and verifies those rows after reading back the radar settings. If they differ, check **Saved** before retrying. Tapping **Saved** opens Home Assistant's direct threshold control, which writes independently of Apply.

Each new **Start** clears the previous timer, all 18 peaks, the detection count, recent detections, threshold crossings and **Last Radar Detection**. It keeps your zone selection, margins and saved thresholds. Apply requires a stopped sample with valid data and at least one changed threshold in a checked row.

Margins use ESPHome preferences. Samples live in RAM and clear on reboot.

### Detections

Expand the detection count for the five most recent transitions from clear to present during sampling. An existing target at Start does not count again. The light may stay on across several detections. Orange arrows on Move or Still identify channels that exceeded their saved threshold during the run, even after you apply new values.

The panel uses [the LD2410 gate ranges](https://aio-ld2410.readthedocs.io/en/stable/start/concepts.html#gates-gates-everywhere) and marks estimates with ≈. The list follows the current distance resolution. Each detection keeps its own step (20 or 75 cm). Gate 0 is shown at 0m. With the 75 cm step, row `1: 0-0.75m` covers positive distances through 75 cm and row 2 covers 76 through 150 cm. It uses Move when both target types appear together. Missing distance, an unknown step or an out-of-range result leaves the zone unknown. The target energy (E), energy at the estimated gate when available, and saved threshold are separate readings. The estimate cannot prove which gate triggered the event.

After sampling, **Last** shows the latest radar detection and the time Home Assistant received it. Expand the row to compare the gate energy, when available, with the threshold saved at detection time. While Engineering is off, new events leave the calibration count, peaks and suggested thresholds unchanged.

Each bit in the selection represents the corresponding gate from 0 through 8. A value of 511 includes all nine. Apply stays disabled if the selection is missing or empty.

## Built-in automatic calibration

`automatic-calibration.yaml` is an add-on to the manual package and reuses `ld2410_uart` and `ld2410_sensor`. Skip it if your device already uses native background correction. It adds LD2410 Firmware and LD2410 Auto Calibrate (Empty Room).

Requires an LD2410B/C with radar firmware 2.44 or newer. Press the button, leave within about 10 seconds, and keep people and pets out for about 80 seconds total. The radar samples background noise for 60 seconds and saves its own thresholds. ESPHome queries the parameters afterward. Repeated presses are ignored until the sequence finishes.

Avoid other radar controls during this sequence. The automatic package clears the manual sample and locks out manual collection and Apply during its timed sequence. Automatic calibration uses the radar's own margins and collection duration.

This package does not schedule calibration or infer that a room is empty. It sends the command without checking the calibration acknowledgement/status, so verify empty-room clearing and stationary-person detection afterward. Installing or rebooting never starts automatic calibration.
