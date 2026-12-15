## Environment

```json
{
  "kind": "meta",
  "what": "environment",
  "date": "2026-12-15T17:53:50.044Z",
  "regent": "regent v97ed5399@1797296929",
  "commit": "97ed5399a1239bb2c6c4f53135567f44a8a0d066",
  "rex": "rex 1.0.1",
  "jq": "jq-1.7.1-apple",
  "node": "v24.23.0",
  "sh": "GNU bash, version 3.2.57(1)-release (arm64-apple-darwin24)",
  "macos": "15.7.4",
  "cpu": "Apple M1 Pro",
  "ncpu": 10,
  "mem_gb": 32,
  "loadavg": [3.32861328125, 2.18798828125, 2.00732421875],
  "n": {
    "warm": 5,
    "w1": 60,
    "w1att": 20,
    "w2": 3,
    "chat": 100,
    "zoomed": 30,
    "layout": 50,
    "attach": 30,
    "pairs": 10,
    "tui": 100
  },
  "concurrency": 1,
  "only": ["w1", "w2", "w2wt", "w3chat", "w3tui", "w3layout", "w3attach", "w4"]
}
```

## W1: startup and hook replay

Times in ms. _done_ is trigger to observed completion (Regent state and Rex panes where the case has them, else process exit). _exit_ is the triggering process's own exit. CPU is the trigger's process tree (rusage of reaped descendants); _hook CPU_ is what the Daemon-run hooks and layouts used, measured by the same wrapper.

| case                                                  | variant                   |   n | done p50 |   p95 |   max | exit p50 | CPU p50 | CPU total | hook CPU p50 | daemon CPU p50 | peak RSS MiB | failures |
| ----------------------------------------------------- | ------------------------- | --: | -------: | ----: | ----: | -------: | ------: | --------: | -----------: | -------------: | -----------: | -------: |
| startup                                               | node -e 0                 |  60 |     25.8 |  27.1 |  28.2 |        – |    25.2 |      1520 |            – |              – |         42.1 |        0 |
| startup                                               | regent --version          |  60 |    277.3 | 284.0 | 287.5 |        – |   425.3 |     25579 |            – |              – |        165.0 |        0 |
| startup                                               | regent show (daemon call) |  60 |    285.6 | 289.0 | 290.7 |        – |   432.0 |     25913 |            – |              – |        165.2 |        0 |
| startup                                               | sh -c :                   |  60 |      3.2 |   3.3 |   3.9 |        – |     2.3 |       139 |            – |              – |          1.6 |        0 |
| startup                                               | jq .thread.id             |  60 |      2.7 |   3.0 |   3.1 |        – |     2.2 |       133 |            – |              – |          2.1 |        0 |
| startup                                               | rex do -e return          |  60 |     21.6 |  22.1 |  22.4 |        – |    25.3 |      1523 |            – |              – |         35.8 |        0 |
| startup                                               | rex do --args - (payload) |  60 |     21.8 |  22.4 |  23.0 |        – |    25.7 |      1540 |            – |              – |         35.9 |        0 |
| startup                                               | rex session inspect       |  60 |     23.0 |  24.0 |  25.7 |        – |    25.9 |      1562 |            – |              – |         35.2 |        0 |
| replay pre-start, headless parent                     | c                         |  60 |     24.4 |  25.1 |  26.0 |        – |    27.7 |      1670 |            – |              – |         36.0 |        0 |
| replay pre-start, headless parent                     | a                         |  60 |     13.6 |  14.6 |  14.7 |        – |    11.7 |       707 |            – |              – |          2.2 |        0 |
| replay pre-start, headless parent                     | b                         |  60 |      5.6 |   6.1 |   6.2 |        – |     4.5 |       272 |            – |              – |          2.1 |        0 |
| replay pre-start, attached parent, regent stubbed     | c                         |  60 |     27.8 |  28.7 |  29.3 |        – |    30.8 |      1849 |            – |              – |         36.2 |        0 |
| replay pre-start, attached parent, regent stubbed     | a                         |  60 |     16.4 |  17.2 |  18.5 |        – |    14.0 |       847 |            – |              – |          2.1 |        0 |
| replay pre-start, attached parent, regent stubbed     | b                         |  60 |      8.5 |   8.9 |   9.8 |        – |     6.8 |       409 |            – |              – |          2.1 |        0 |
| replay pre-start, attached parent, real regent attach | c                         |  20 |    858.7 | 867.4 | 868.2 |    432.0 |   519.5 |     10372 |            – |              – |        175.2 |        0 |
| replay pre-start, attached parent, real regent attach | a                         |  20 |    849.4 | 855.5 | 856.0 |    420.3 |   502.9 |     10032 |            – |              – |        173.8 |        0 |
| replay pre-start, attached parent, real regent attach | b                         |  20 |    832.5 | 839.7 | 843.8 |    408.2 |   490.2 |      9820 |            – |              – |        173.5 |        0 |

## W2: creates

Times in ms. _done_ is trigger to observed completion (Regent state and Rex panes where the case has them, else process exit). _exit_ is the triggering process's own exit. CPU is the trigger's process tree (rusage of reaped descendants); _hook CPU_ is what the Daemon-run hooks and layouts used, measured by the same wrapper.

| case                     | variant  |   n | done p50 |    p95 |    max | exit p50 | CPU p50 | CPU total | hook CPU p50 | daemon CPU p50 | peak RSS MiB | failures |
| ------------------------ | -------- | --: | -------: | -----: | -----: | -------: | ------: | --------: | -----------: | -------------: | -----------: | -------: |
| create 10, seq task      | a        |   3 |   3328.5 | 3349.1 | 3351.4 |   3134.3 |  4563.7 |     13680 |        147.4 |            840 |        171.7 |        0 |
| create 10, seq task      | b        |   3 |   3356.1 | 3385.3 | 3388.6 |   3168.1 |  4561.4 |     13688 |         53.3 |            840 |        170.1 |        0 |
| create 10, seq task      | c        |   3 |   3347.8 | 3351.6 | 3352.0 |   3130.8 |  4554.8 |     13669 |        305.4 |            830 |        173.7 |        0 |
| create 10, seq task      | ctl      |   3 |   3270.1 | 3275.2 | 3275.8 |   3143.6 |  4555.0 |     13677 |          0.0 |            700 |        172.1 |        0 |
| create 10, batch task    | a        |   3 |   1449.4 | 1455.2 | 1455.8 |    321.0 |   438.6 |      1314 |        127.0 |            310 |        162.2 |        0 |
| create 10, batch task    | b        |   3 |   1414.3 | 1424.6 | 1425.7 |    320.3 |   438.4 |      1317 |         49.0 |            300 |        162.3 |        0 |
| create 10, batch task    | c        |   3 |   1485.3 | 1485.8 | 1485.8 |    318.7 |   437.8 |      1313 |        296.4 |            320 |        162.0 |        0 |
| create 10, batch task    | ctl      |   3 |   1327.1 | 1341.7 | 1343.3 |    317.8 |   439.3 |      1318 |          0.0 |            270 |        163.9 |        0 |
| create 10, seq idle      | a        |   3 |   3053.6 | 3055.3 | 3055.4 |   3027.3 |  4368.1 |     13085 |        120.5 |            140 |        164.6 |        0 |
| create 10, seq idle      | b        |   3 |   3047.0 | 3047.7 | 3047.8 |   3027.1 |  4360.0 |     13076 |         46.8 |            140 |        166.5 |        0 |
| create 10, seq idle      | c        |   3 |   3071.5 | 3093.1 | 3095.5 |   3036.3 |  4386.2 |     13148 |        288.5 |            150 |        169.3 |        0 |
| create 10, seq idle      | ctl      |   3 |   3001.2 | 3027.1 | 3030.0 |   3000.9 |  4347.4 |     13067 |          0.0 |             60 |        166.8 |        0 |
| create 5 idle, workspace | isolated |   3 |   1953.5 | 1956.9 | 1957.3 |        – |  2192.4 |      6574 |            – |            110 |          0.0 |        0 |
| create 5 idle, workspace | shared   |   3 |   1500.4 | 1503.6 | 1504.0 |        – |  2180.8 |      6538 |            – |             40 |          0.0 |        0 |

## W3: chat, layouts, attach/detach, TUI

Times in ms. _done_ is trigger to observed completion (Regent state and Rex panes where the case has them, else process exit). _exit_ is the triggering process's own exit. CPU is the trigger's process tree (rusage of reaped descendants); _hook CPU_ is what the Daemon-run hooks and layouts used, measured by the same wrapper.

| case                               | variant |   n | done p50 |   p95 |   max | exit p50 | CPU p50 | CPU total | hook CPU p50 | daemon CPU p50 | peak RSS MiB | failures |
| ---------------------------------- | ------- | --: | -------: | ----: | ----: | -------: | ------: | --------: | -----------: | -------------: | -----------: | -------: |
| chat enter, unzoomed               | c       | 100 |     38.2 |  39.8 |  48.2 |        – |    37.8 |      3727 |            – |              – |         38.4 |        0 |
| chat leave, unzoomed               | c       | 100 |     38.2 |  40.4 |  44.0 |        – |    37.7 |      3721 |            – |              – |         38.6 |        0 |
| chat enter, unzoomed               | a       | 100 |    109.7 | 113.3 | 115.1 |        – |   117.4 |     11723 |            – |              – |         37.6 |        0 |
| chat leave, unzoomed               | a       | 100 |    110.4 | 112.6 | 115.6 |        – |   118.4 |     11832 |            – |              – |         37.7 |        0 |
| chat enter, unzoomed               | b       | 100 |     98.9 | 103.0 | 105.3 |        – |   108.0 |     10771 |            – |              – |         37.6 |        0 |
| chat leave, unzoomed               | b       | 100 |     99.1 | 101.6 | 104.3 |        – |   108.5 |     10836 |            – |              – |         37.7 |        0 |
| chat enter, origin already zoomed  | c       |  30 |     34.0 |  35.5 |  35.7 |        – |    34.1 |      1008 |            – |              – |         37.9 |        0 |
| chat leave, origin already zoomed  | c       |  30 |     34.1 |  35.5 |  35.7 |        – |    33.8 |       996 |            – |              – |         38.0 |        0 |
| chat enter, origin already zoomed  | a       |  30 |     71.6 |  75.6 |  78.0 |        – |    76.9 |      2308 |            – |              – |         37.4 |        0 |
| chat leave, origin already zoomed  | a       |  30 |     72.3 |  73.6 |  74.1 |        – |    77.1 |      2312 |            – |              – |         37.1 |        0 |
| chat enter, origin already zoomed  | b       |  30 |     63.9 |  65.2 |  66.2 |        – |    70.0 |      2101 |            – |              – |         37.7 |        0 |
| chat leave, origin already zoomed  | b       |  30 |     63.7 |  65.4 |  65.6 |        – |    70.0 |      2094 |            – |              – |         37.4 |        0 |
| chat enter, sibling already zoomed | c       |  30 |     34.0 |  35.6 |  41.5 |        – |    34.1 |       997 |            – |              – |         37.9 |        0 |
| chat leave, sibling already zoomed | c       |  30 |     33.8 |  35.7 |  37.0 |        – |    33.8 |       995 |            – |              – |         38.0 |        0 |
| chat enter, sibling already zoomed | a       |  30 |     72.0 |  74.0 |  74.8 |        – |    77.1 |      2314 |            – |              – |         37.3 |        0 |
| chat leave, sibling already zoomed | a       |  30 |     71.7 |  74.5 |  75.5 |        – |    76.6 |      2291 |            – |              – |         37.2 |        0 |
| chat enter, sibling already zoomed | b       |  30 |     63.9 |  67.5 |  70.1 |        – |    69.6 |      2102 |            – |              – |         37.4 |        0 |
| chat leave, sibling already zoomed | b       |  30 |     63.6 |  65.2 |  67.6 |        – |    69.7 |      2096 |            – |              – |         37.2 |        0 |
| split open (layout script)         | c       |  50 |     52.0 |  54.3 |  55.4 |        – |    38.1 |      1911 |            – |              – |         36.4 |        0 |
| split close (rex block.close)      | c       |  50 |     24.9 |  26.0 |  30.4 |        – |    28.5 |      1425 |            – |              – |         35.2 |        0 |
| split open (layout script)         | a       |  50 |     67.8 |  70.7 |  80.2 |        – |    52.2 |      2626 |            – |              – |         36.1 |        0 |
| split close (rex block.close)      | a       |  50 |     25.0 |  27.1 |  33.3 |        – |    28.6 |      1433 |            – |              – |         35.0 |        0 |
| split open (layout script)         | b       |  50 |     49.7 |  52.3 |  55.4 |        – |    35.8 |      1803 |            – |              – |         36.1 |        0 |
| split close (rex block.close)      | b       |  50 |     24.7 |  25.7 |  29.9 |        – |    28.3 |      1408 |            – |              – |         35.0 |        0 |
| tab open (layout script)           | c       |  50 |     52.3 |  54.9 |  57.1 |        – |    38.3 |      1911 |            – |              – |         37.7 |        0 |
| tab close (rex block.close)        | c       |  50 |     23.4 |  24.9 |  26.7 |        – |    26.2 |      1315 |            – |              – |         35.2 |        0 |
| tab open (layout script)           | a       |  50 |    113.3 | 117.1 | 122.2 |        – |   109.4 |      5465 |            – |              – |         36.9 |        0 |
| tab close (rex block.close)        | a       |  50 |     23.1 |  23.9 |  26.0 |        – |    26.2 |      1308 |            – |              – |         34.9 |        0 |
| tab open (layout script)           | b       |  50 |     98.9 | 102.0 | 103.1 |        – |    96.6 |      4837 |            – |              – |         36.9 |        0 |
| tab close (rex block.close)        | b       |  50 |     23.1 |  23.8 |  26.7 |        – |    26.1 |      1314 |            – |              – |         35.1 |        0 |
| attach (split layout)              | c       |  30 |    837.9 | 847.3 | 853.2 |    404.2 |   488.6 |     14656 |            – |              – |        173.0 |        0 |
| detach                             | c       |  30 |    338.6 | 341.9 | 344.3 |    330.7 |   476.2 |     14288 |            – |              – |        174.1 |        0 |
| attach (split layout)              | a       |  30 |    818.0 | 827.2 | 828.2 |    419.2 |   488.5 |     14632 |            – |              – |        173.8 |        0 |
| detach                             | a       |  30 |    338.0 | 342.9 | 344.5 |    330.5 |   476.6 |     14297 |            – |              – |        174.4 |        0 |
| attach (split layout)              | b       |  30 |    800.7 | 811.2 | 813.7 |    403.7 |   488.4 |     14651 |            – |              – |        175.1 |        0 |
| detach                             | b       |  30 |    339.1 | 346.8 | 349.0 |    331.4 |   478.0 |     14329 |            – |              – |        173.3 |        0 |
| TUI chat enter (key to zoom)       | c       | 100 |     84.2 |  86.3 |  89.2 |        – |       – |         0 |            – |              – |          0.0 |        0 |
| TUI chat leave (key to unzoom)     | c       | 100 |     81.5 |  83.9 |  85.8 |        – |       – |         0 |            – |              – |          0.0 |        0 |
| TUI chat enter (key to zoom)       | a       | 100 |    142.5 | 145.8 | 148.8 |        – |       – |         0 |            – |              – |          0.0 |        0 |
| TUI chat leave (key to unzoom)     | a       | 100 |    139.8 | 141.9 | 152.1 |        – |       – |         0 |            – |              – |          0.0 |        0 |
| TUI chat enter (key to zoom)       | b       | 100 |    144.0 | 146.7 | 153.4 |        – |       – |         0 |            – |              – |          0.0 |        0 |
| TUI chat leave (key to unzoom)     | b       | 100 |    141.1 | 143.4 | 147.0 |        – |       – |         0 |            – |              – |          0.0 |        0 |

## W4: worker/reviewer pairs (follow-parent hook)

Times in ms. _done_ is trigger to observed completion (Regent state and Rex panes where the case has them, else process exit). _exit_ is the triggering process's own exit. CPU is the trigger's process tree (rusage of reaped descendants); _hook CPU_ is what the Daemon-run hooks and layouts used, measured by the same wrapper.

| case                                               | variant |   n | done p50 |    p95 |    max | exit p50 | CPU p50 | CPU total | hook CPU p50 | daemon CPU p50 | peak RSS MiB | failures |
| -------------------------------------------------- | ------- | --: | -------: | -----: | -----: | -------: | ------: | --------: | -----------: | -------------: | -----------: | -------: |
| reviewer pre-start: attach beside attached parent  | b       |  10 |   1171.0 | 1187.4 | 1196.7 |    330.9 |   479.4 |      4806 |        493.6 |             70 |        175.1 |        0 |
| parent detach: untouched reviewer detaches         | b       |  10 |    686.0 |  698.2 |  700.9 |    308.4 |   446.0 |      4456 |        487.7 |             40 |        172.5 |        0 |
| parent reattach, Request active: reviewer reopens  | b       |  10 |   1763.3 | 1781.9 | 1784.7 |    405.8 |   491.5 |      4915 |        552.9 |            160 |        172.2 |        0 |
| Request ends: reviewer detaches                    | b       |  10 |    664.4 |  673.2 |  673.3 |    315.9 |   453.6 |      4532 |        442.0 |             40 |        170.9 |        0 |
| parent detach, no Request                          | b       |  10 |    717.5 |  790.3 |  842.1 |    335.3 |   483.5 |      4838 |        492.8 |             60 |        174.2 |        0 |
| parent reattach, no Request: reviewer stays closed | b       |  10 |    946.5 |  952.7 |  953.2 |    392.0 |   477.6 |      4766 |         42.0 |             70 |        175.1 |        0 |
| reviewer pre-start: attach beside attached parent  | c       |  10 |   1192.7 | 1204.8 | 1207.6 |    331.8 |   480.6 |      4808 |        516.8 |             70 |        174.4 |        0 |
| parent detach: untouched reviewer detaches         | c       |  10 |    706.1 |  716.2 |  716.8 |    308.9 |   447.0 |      4474 |        516.5 |             40 |        171.3 |        0 |
| parent reattach, Request active: reviewer reopens  | c       |  10 |   1782.5 | 1823.3 | 1849.2 |    406.0 |   490.6 |      4910 |        577.8 |            170 |        173.8 |        0 |
| Request ends: reviewer detaches                    | c       |  10 |    677.0 |  684.2 |  684.2 |    313.5 |   451.1 |      4506 |        465.4 |             40 |        171.1 |        0 |
| parent detach, no Request                          | c       |  10 |    835.4 |  850.9 |  855.0 |    333.0 |   484.5 |      4840 |        517.3 |             70 |        172.0 |        0 |
| parent reattach, no Request: reviewer stays closed | c       |  10 |    962.0 |  973.0 |  974.1 |    383.5 |   469.2 |      4684 |         66.5 |             75 |        172.9 |        0 |
| reviewer pre-start: attach beside attached parent  | a       |  10 |   1180.6 | 1190.9 | 1193.8 |    331.1 |   480.0 |      4788 |        500.8 |             70 |        171.5 |        0 |
| parent detach: untouched reviewer detaches         | a       |  10 |    699.3 |  704.7 |  704.9 |    309.2 |   447.8 |      4483 |        494.4 |             40 |        170.0 |        0 |
| parent reattach, Request active: reviewer reopens  | a       |  10 |   1779.8 | 1785.8 | 1785.9 |    406.1 |   491.5 |      4909 |        558.9 |            160 |        173.8 |        0 |
| Request ends: reviewer detaches                    | a       |  10 |    663.2 |  671.9 |  676.4 |    313.0 |   449.6 |      4502 |        445.4 |             40 |        168.8 |        0 |
| parent detach, no Request                          | a       |  10 |    733.5 |  835.4 |  837.8 |    336.0 |   485.0 |      4838 |        502.8 |             65 |        172.8 |        0 |
| parent reattach, no Request: reviewer stays closed | a       |  10 |    956.3 |  965.2 |  966.6 |    394.3 |   478.8 |      4766 |         49.9 |             75 |        175.2 |        0 |

## Subprocess launches per hook run (exec count, counting shims)

| case                                | execs           |
| ----------------------------------- | --------------- |
| follow-parent a, headless parent    | jq×3            |
| follow-parent a, attached parent    | jq×3, regent×1  |
| follow-parent a, post-parent-detach | jq×2, regent×1  |
| follow-parent b, headless parent    | jq×1            |
| follow-parent b, attached parent    | jq×1, regent×1  |
| follow-parent b, post-parent-detach | jq×1, regent×1  |
| follow-parent c, headless parent    | rex×1           |
| follow-parent c, attached parent    | rex×1, regent×1 |
| follow-parent c, post-parent-detach | rex×1, regent×1 |
| chat-zoom a, enter                  | jq×5, rex×3     |
| chat-zoom a, leave                  | jq×5, rex×3     |
| chat-zoom b, enter                  | jq×3, rex×3     |
| chat-zoom b, leave                  | jq×3, rex×3     |
| chat-zoom c, enter                  | rex×1           |
| chat-zoom c, leave                  | rex×1           |
| split layout a                      | jq×5, rex×1     |
| split layout b                      | jq×1, rex×1     |
| split layout c                      | jq×1, rex×1     |
| tab layout a                        | jq×7, rex×3     |
| tab layout b                        | jq×3, rex×3     |
| tab layout c                        | jq×1, rex×1     |

## Progressive slowdown: median of first 20% vs last 20% of measured reps

| case                                                  | variant                   |   n | first 20% p50 | last 20% p50 | ratio |
| ----------------------------------------------------- | ------------------------- | --: | ------------: | -----------: | ----: |
| startup                                               | node -e 0                 |  60 |          26.0 |         26.5 |  1.02 |
| startup                                               | regent --version          |  60 |         279.1 |        277.0 |  0.99 |
| startup                                               | regent show (daemon call) |  60 |         286.1 |        286.7 |  1.00 |
| startup                                               | sh -c :                   |  60 |           3.2 |          3.2 |  1.01 |
| startup                                               | jq .thread.id             |  60 |           2.8 |          2.7 |  0.98 |
| startup                                               | rex do -e return          |  60 |          21.6 |         21.6 |  1.00 |
| startup                                               | rex do --args - (payload) |  60 |          21.7 |         21.5 |  0.99 |
| startup                                               | rex session inspect       |  60 |          23.0 |         22.9 |  1.00 |
| replay pre-start, headless parent                     | c                         |  60 |          24.2 |         24.5 |  1.01 |
| replay pre-start, headless parent                     | a                         |  60 |          13.7 |         13.5 |  0.99 |
| replay pre-start, headless parent                     | b                         |  60 |           5.7 |          5.6 |  0.98 |
| replay pre-start, attached parent, regent stubbed     | c                         |  60 |          27.8 |         27.8 |  1.00 |
| replay pre-start, attached parent, regent stubbed     | a                         |  60 |          16.3 |         16.4 |  1.01 |
| replay pre-start, attached parent, regent stubbed     | b                         |  60 |           8.4 |          8.4 |  1.00 |
| replay pre-start, attached parent, real regent attach | c                         |  20 |         866.0 |        861.5 |  0.99 |
| replay pre-start, attached parent, real regent attach | a                         |  20 |         850.2 |        843.7 |  0.99 |
| replay pre-start, attached parent, real regent attach | b                         |  20 |         835.6 |        832.3 |  1.00 |
| chat enter, unzoomed                                  | c                         | 100 |          38.5 |         38.3 |  0.99 |
| chat leave, unzoomed                                  | c                         | 100 |          37.8 |         38.0 |  1.00 |
| chat enter, unzoomed                                  | a                         | 100 |         110.0 |        109.7 |  1.00 |
| chat leave, unzoomed                                  | a                         | 100 |         110.2 |        110.0 |  1.00 |
| chat enter, unzoomed                                  | b                         | 100 |          98.6 |         99.0 |  1.00 |
| chat leave, unzoomed                                  | b                         | 100 |          99.3 |         99.0 |  1.00 |
| chat enter, origin already zoomed                     | c                         |  30 |          33.9 |         34.3 |  1.01 |
| chat leave, origin already zoomed                     | c                         |  30 |          34.1 |         33.9 |  1.00 |
| chat enter, origin already zoomed                     | a                         |  30 |          72.3 |         71.7 |  0.99 |
| chat leave, origin already zoomed                     | a                         |  30 |          71.9 |         72.5 |  1.01 |
| chat enter, origin already zoomed                     | b                         |  30 |          64.1 |         63.2 |  0.99 |
| chat leave, origin already zoomed                     | b                         |  30 |          64.1 |         63.1 |  0.98 |
| chat enter, sibling already zoomed                    | c                         |  30 |          34.4 |         34.4 |  1.00 |
| chat leave, sibling already zoomed                    | c                         |  30 |          34.1 |         33.6 |  0.99 |
| chat enter, sibling already zoomed                    | a                         |  30 |          71.2 |         71.9 |  1.01 |
| chat leave, sibling already zoomed                    | a                         |  30 |          71.7 |         71.0 |  0.99 |
| chat enter, sibling already zoomed                    | b                         |  30 |          64.3 |         64.7 |  1.01 |
| chat leave, sibling already zoomed                    | b                         |  30 |          64.0 |         63.9 |  1.00 |
| split open (layout script)                            | c                         |  50 |          51.5 |         52.4 |  1.02 |
| split close (rex block.close)                         | c                         |  50 |          24.5 |         25.1 |  1.02 |
| split open (layout script)                            | a                         |  50 |          67.6 |         68.1 |  1.01 |
| split close (rex block.close)                         | a                         |  50 |          25.1 |         25.1 |  1.00 |
| split open (layout script)                            | b                         |  50 |          49.8 |         49.8 |  1.00 |
| split close (rex block.close)                         | b                         |  50 |          25.0 |         24.8 |  0.99 |
| tab open (layout script)                              | c                         |  50 |          52.4 |         52.4 |  1.00 |
| tab close (rex block.close)                           | c                         |  50 |          23.8 |         23.3 |  0.98 |
| tab open (layout script)                              | a                         |  50 |         113.1 |        113.2 |  1.00 |
| tab close (rex block.close)                           | a                         |  50 |          23.1 |         22.8 |  0.99 |
| tab open (layout script)                              | b                         |  50 |          99.8 |         99.2 |  0.99 |
| tab close (rex block.close)                           | b                         |  50 |          23.1 |         23.1 |  1.00 |
| attach (split layout)                                 | c                         |  30 |         835.3 |        839.1 |  1.00 |
| detach                                                | c                         |  30 |         336.1 |        339.3 |  1.01 |
| attach (split layout)                                 | a                         |  30 |         814.8 |        817.8 |  1.00 |
| detach                                                | a                         |  30 |         336.2 |        338.4 |  1.01 |
| attach (split layout)                                 | b                         |  30 |         795.5 |        801.6 |  1.01 |
| detach                                                | b                         |  30 |         337.8 |        341.0 |  1.01 |
| TUI chat enter (key to zoom)                          | c                         | 100 |          83.6 |         84.1 |  1.01 |
| TUI chat leave (key to unzoom)                        | c                         | 100 |          81.6 |         81.7 |  1.00 |
| TUI chat enter (key to zoom)                          | a                         | 100 |         143.1 |        142.0 |  0.99 |
| TUI chat leave (key to unzoom)                        | a                         | 100 |         140.5 |        139.4 |  0.99 |
| TUI chat enter (key to zoom)                          | b                         | 100 |         144.6 |        144.0 |  1.00 |
| TUI chat leave (key to unzoom)                        | b                         | 100 |         141.7 |        140.6 |  0.99 |
| reviewer pre-start: attach beside attached parent     | b                         |  10 |        1182.6 |       1169.9 |  0.99 |
| parent detach: untouched reviewer detaches            | b                         |  10 |         690.8 |        683.1 |  0.99 |
| parent reattach, Request active: reviewer reopens     | b                         |  10 |        1762.6 |       1768.9 |  1.00 |
| Request ends: reviewer detaches                       | b                         |  10 |         656.8 |        658.3 |  1.00 |
| parent detach, no Request                             | b                         |  10 |         717.4 |        717.2 |  1.00 |
| parent reattach, no Request: reviewer stays closed    | b                         |  10 |         945.7 |        941.5 |  1.00 |
| reviewer pre-start: attach beside attached parent     | c                         |  10 |        1194.3 |       1184.1 |  0.99 |
| parent detach: untouched reviewer detaches            | c                         |  10 |         707.2 |        704.1 |  1.00 |
| parent reattach, Request active: reviewer reopens     | c                         |  10 |        1814.5 |       1779.0 |  0.98 |
| Request ends: reviewer detaches                       | c                         |  10 |         676.9 |        675.4 |  1.00 |
| parent detach, no Request                             | c                         |  10 |         783.2 |        850.5 |  1.09 |
| parent reattach, no Request: reviewer stays closed    | c                         |  10 |         972.9 |        957.9 |  0.98 |
| reviewer pre-start: attach beside attached parent     | a                         |  10 |        1180.4 |       1181.5 |  1.00 |
| parent detach: untouched reviewer detaches            | a                         |  10 |         694.3 |        691.6 |  1.00 |
| parent reattach, Request active: reviewer reopens     | a                         |  10 |        1782.3 |       1772.0 |  0.99 |
| Request ends: reviewer detaches                       | a                         |  10 |         661.3 |        657.5 |  0.99 |
| parent detach, no Request                             | a                         |  10 |         733.0 |        727.4 |  0.99 |
| parent reattach, no Request: reviewer stays closed    | a                         |  10 |         956.2 |        957.7 |  1.00 |

## Daemon, Rex server and TUI accounting per segment

| segment                        | wall s | daemon CPU ms | daemon RSS MiB start→end | Rex server CPU ms (shared server) | Daemon-run hook runs | their CPU ms |
| ------------------------------ | -----: | ------------: | -----------------------: | --------------------------------: | -------------------: | -----------: |
| w1-startup                     |   44.2 |           570 |                  239→198 |                               300 |                    0 |            0 |
| w1-replay-headless             |    3.2 |             0 |                  198→198 |                               330 |                    0 |            0 |
| w1-replay-attached-stub        |    3.9 |            20 |                  198→198 |                                50 |                    0 |            0 |
| w1-replay-attached-real        |   90.7 |          4910 |                  198→260 |                              3420 |                   75 |         2925 |
| w3-chat-unzoomed               |   69.9 |            10 |                  243→243 |                             10180 |                    0 |            0 |
| w3-chat-origin already zoomed  |   17.4 |             0 |                  243→243 |                              2480 |                    0 |            0 |
| w3-chat-sibling already zoomed |   17.4 |             0 |                  243→243 |                              2490 |                    0 |            0 |
| w3-layout-split                |   26.9 |             0 |                  243→243 |                              4030 |                    0 |            0 |
| w3-layout-tab                  |   31.4 |            10 |                  243→243 |                              4360 |                    0 |            0 |
| w3-attach                      |  126.9 |          6130 |                  243→289 |                              4700 |                  105 |         4467 |
| w3-tui                         |   93.6 |           710 |                  289→290 |                             17840 |                    0 |            0 |
| w4-round-0                     |   23.1 |          1720 |                  290→290 |                               600 |                   35 |         8836 |
| w4-round-1                     |   23.4 |          1740 |                  290→293 |                               670 |                   36 |         9433 |
| w4-round-2                     |   23.2 |          1720 |                  293→303 |                               660 |                   36 |         9437 |
| w4-round-3                     |   23.3 |          1750 |                  303→308 |                               670 |                   36 |         9420 |
| w4-round-4                     |   23.4 |          1700 |                  308→310 |                               640 |                   36 |         9463 |
| w4-round-5                     |   23.4 |          1820 |                  310→350 |                               700 |                   36 |         9440 |
| w4-round-6                     |   23.3 |          1720 |                  350→353 |                               660 |                   36 |         9372 |
| w4-round-7                     |   23.4 |          1680 |                  353→356 |                               650 |                   36 |         9411 |
| w4-round-8                     |   23.5 |          1700 |                  356→357 |                               660 |                   36 |         9417 |
| w4-round-9                     |   23.3 |          1720 |                  357→357 |                               660 |                   36 |         9380 |
| w4-round-10                    |   23.2 |          1950 |                  357→257 |                               670 |                   36 |         9396 |

- {"kind":"meta","what":"before","step":"w1","daemon_rss_kb":237040,"rex_server_rss_kb":898144,"loadavg":[3.32861328125,2.18798828125,2.00732421875]}
- {"kind":"meta","what":"payload_bytes","headless":1945,"attached":2452}
- {"kind":"meta","what":"after","step":"w1","daemon_rss_kb":266768,"rex_server_rss_kb":898688,"loadavg":[3.876953125,2.80810546875,2.27783203125]}
- {"kind":"meta","what":"before","step":"w2","daemon_rss_kb":266768,"rex_server_rss_kb":898688,"loadavg":[3.876953125,2.80810546875,2.27783203125]}
- {"kind":"meta","what":"after","step":"w2","daemon_rss_kb":358848,"rex_server_rss_kb":897936,"loadavg":[2.53515625,2.62060546875,2.2783203125]}
- {"kind":"meta","what":"before","step":"w2wt","daemon_rss_kb":358848,"rex_server_rss_kb":897936,"loadavg":[2.53515625,2.62060546875,2.2783203125]}
- {"kind":"meta","what":"after","step":"w2wt","daemon_rss_kb":249152,"rex_server_rss_kb":897920,"loadavg":[2.30029296875,2.55419921875,2.2626953125]}
- {"kind":"meta","what":"before","step":"w3chat","daemon_rss_kb":249152,"rex_server_rss_kb":897920,"loadavg":[2.30029296875,2.55419921875,2.2626953125]}
- {"kind":"meta","what":"after","step":"w3chat","daemon_rss_kb":249200,"rex_server_rss_kb":899312,"loadavg":[2.9912109375,2.7705078125,2.38037109375]}
- {"kind":"meta","what":"before","step":"w3layout","daemon_rss_kb":249200,"rex_server_rss_kb":899312,"loadavg":[2.9912109375,2.7705078125,2.38037109375]}
- {"kind":"meta","what":"after","step":"w3layout","daemon_rss_kb":249200,"rex_server_rss_kb":899616,"loadavg":[3.7607421875,3.03662109375,2.50439453125]}
- {"kind":"meta","what":"before","step":"w3attach","daemon_rss_kb":249200,"rex_server_rss_kb":899616,"loadavg":[3.7607421875,3.03662109375,2.50439453125]}
- {"kind":"meta","what":"after","step":"w3attach","daemon_rss_kb":296400,"rex_server_rss_kb":899648,"loadavg":[4.0361328125,3.396484375,2.71728515625]}
- {"kind":"meta","what":"before","step":"w3tui","daemon_rss_kb":296400,"rex_server_rss_kb":899648,"loadavg":[4.0361328125,3.396484375,2.71728515625]}
- {"kind":"meta","what":"tui","rss_kb_start":212768,"rss_kb_end":322480,"cpu_ms":4720}
- {"kind":"meta","what":"after","step":"w3tui","daemon_rss_kb":296944,"rex_server_rss_kb":898288,"loadavg":[2.9775390625,3.2216796875,2.72265625]}
- {"kind":"meta","what":"before","step":"w4","daemon_rss_kb":296944,"rex_server_rss_kb":898288,"loadavg":[2.9775390625,3.2216796875,2.72265625]}
- {"kind":"meta","what":"after","step":"w4","daemon_rss_kb":263104,"rex_server_rss_kb":899776,"loadavg":[4.6279296875,3.82763671875,3.10986328125]}
- leftovers: { "processes": 0, "rexSessionLeft": false }
