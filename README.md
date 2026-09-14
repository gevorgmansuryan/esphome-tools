# ESPHome LD2410 calibration packages

Use both packages to keep the existing manual calibration controls and add the radar firmware's built-in background calibration button.

```yaml
packages:
  ld2410:
    url: https://github.com/gevorgmansuryan/esphome-tools
    files:
      - path: packages/ld2410/manual-calibration.yaml
        vars:
          tx_pin: GPIO21
          rx_pin: GPIO20
          default_collection_seconds: 30
          default_move_margin: 2
          default_still_margin: 1
          g0_move: 50
          g1_move: 50
          g0_still: 0
          g1_still: 0
      - path: packages/ld2410/automatic-calibration.yaml
```

## Manual calibration

`manual-calibration.yaml` replaces `packages/ld2410.yaml`. It includes the UART, LD2410 sensors and controls. Start Calibration collects peak moving/still energy per gate; Apply Config writes those values plus your margins and fixed gate overrides.

## Built-in automatic calibration

`automatic-calibration.yaml` is an add-on to the manual package and reuses `ld2410_uart` and `ld2410_sensor`. It adds LD2410 Firmware and LD2410 Auto Calibrate (Empty Room).

Requires an LD2410B/C with radar firmware 2.44 or newer. Press the button, leave within about 10 seconds, and keep people and pets out for about 80 seconds total. The radar samples background noise for 60 seconds and saves its own thresholds; ESPHome queries the parameters afterward. Repeated presses are ignored until the sequence finishes.

Do not use Start Calibration, Apply Config, or other radar configuration controls during this sequence. Apply Config afterward would replace the radar's new thresholds with the manual values. The automatic sequence does not use the manual margins or collection duration.

This package does not schedule calibration or infer that a room is empty. It sends the command without checking the calibration acknowledgement/status, so verify empty-room clearing and stationary-person detection afterward. Installing or rebooting never starts calibration.
