# TUI memory and Chat latency (#929)

```json
{"kind":"meta","date":"2026-12-15T20:00:39.278Z","commit":"e063ed16","node":"v24.23.0","rex":"rex 1.0.1","cpu":"Apple M1 Pro","cores":10,"mem_gib":32,"os":"Darwin 24.6.0","loadavg":[3.6,3.9,3],"visits":1000,"every":50,"warm":10,"turns":400,"threads":6,"recorded":10,"scroll_pages":8,"hooks":true,"passive":true}
{"kind":"fixture","threads":6,"turns":400,"session_bytes_each":2805219}
```

## Visit latency, ms (warmups excluded)

| phase     |    n | failed | open p50 | open p95 | open max | open first/last 20% | leave p50 | leave p95 | page back ×8 p50 |
| --------- | ---: | -----: | -------: | -------: | -------: | ------------------: | --------: | --------: | ---------------: |
| populated | 1000 |      0 |     57.5 |     63.3 |     96.3 |    59.2 / 56.9 (1×) |      63.4 |      69.2 |                – |

## Memory as found (no forced GC), MiB

Visit -N is before the warmup visits; visit 0 is after them.

| phase     | visit | heap as found | RSS as found | heap retained | heap total | external | RSS after GC | TUI CPU s |
| --------- | ----: | ------------: | -----------: | ------------: | ---------: | -------: | -----------: | --------: |
| populated |   -10 |          57.4 |          194 |             – |          – |        – |            – |       0.6 |
| populated |     0 |            72 |        260.8 |             – |          – |        – |            – |       1.6 |
| populated |    50 |          61.1 |        334.3 |             – |          – |        – |            – |       4.5 |
| populated |   100 |          77.3 |        334.2 |             – |          – |        – |            – |       7.3 |
| populated |   150 |          66.3 |        335.9 |             – |          – |        – |            – |        10 |
| populated |   200 |          75.9 |          340 |             – |          – |        – |            – |      12.6 |
| populated |   250 |          51.1 |        343.8 |             – |          – |        – |            – |      15.2 |
| populated |   300 |          56.1 |        344.9 |             – |          – |        – |            – |      17.7 |
| populated |   350 |          61.9 |          344 |             – |          – |        – |            – |      20.3 |
| populated |   400 |          62.6 |        348.6 |             – |          – |        – |            – |      22.9 |
| populated |   450 |          70.4 |        348.5 |             – |          – |        – |            – |      25.5 |
| populated |   500 |          81.3 |        349.9 |             – |          – |        – |            – |      28.1 |
| populated |   550 |          94.1 |        367.1 |             – |          – |        – |            – |      30.7 |
| populated |   600 |          92.3 |        368.2 |             – |          – |        – |            – |      33.2 |
| populated |   650 |          73.1 |        368.6 |             – |          – |        – |            – |      35.7 |
| populated |   700 |            69 |        368.7 |             – |          – |        – |            – |      38.3 |
| populated |   750 |          77.6 |        369.1 |             – |          – |        – |            – |      40.8 |
| populated |   800 |          84.1 |        368.7 |             – |          – |        – |            – |      43.3 |
| populated |   850 |          87.9 |        368.4 |             – |          – |        – |            – |      45.9 |
| populated |   900 |          68.7 |        369.2 |             – |          – |        – |            – |      48.3 |
| populated |   950 |          66.6 |        369.6 |             – |          – |        – |            – |      50.8 |
| populated |  1000 |          99.9 |        369.6 |             – |          – |        – |            – |      53.2 |

## Growth per 100 visits over the second half (least squares), MiB

| phase     | heap retained | RSS after GC | RSS as found |
| --------- | ------------: | -----------: | -----------: |
| populated |             – |            – |            2 |
