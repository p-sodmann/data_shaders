// The instruction card behind each module's ? key: what the instrument shows
// and how to read it. One entry per panel type in the registry (a test holds
// them in step). An entry is { shows, read: [lines] }, or (options) => that,
// for an instrument whose options change what it shows.

const READOUT = {
  latency: 'The station\'s median (P50) request latency right now, in milliseconds.',
  throughput: 'Requests served per second right now.',
  errors: 'The share of requests that failed, in per cent.',
};

export const HELP = Object.freeze({
  tape: {
    shows: 'Four hours of P50 latency as a tape of ridgelines, one row per 10 minutes.',
    read: [
      'The front row is the current 10 minutes, written left to right by the beam. When it is full the tape steps back a row.',
      'Every row shares the same time axis, so something that repeats on the clock lines up as a vertical seam.',
      'An incident leaves a ridge that stays in view for four hours as it recedes.',
      'Static under a ridge is the error rate. The dashed lines are the warn and crit limits.',
    ],
  },
  meter: {
    shows: 'How saturated the cluster is, from idle to full, on a needle meter.',
    read: [
      'The needle is damped like a real moving-coil meter: it swings and settles, it does not jump.',
      'The amber and orange arcs are the warn and crit limits for saturation.',
    ],
  },
  matrix: {
    shows: 'One lamp per node of the station.',
    read: [
      'The fill from the bottom is the node\'s load; the colour is its state.',
      'Warn breathes, crit blinks, and an offline node goes dark with a strike-through.',
      'The header counts the nodes in each state.',
    ],
  },
  readout: (o) => ({
    shows: READOUT[o.signal] ?? READOUT.latency,
    read: [
      'The big digits are the current value; the bar below fills along the scale.',
      'Each segment is coloured by where it sits on the scale, so the bar shows where warn and crit begin.',
      'Choose latency, throughput or errors in the service panel.',
    ],
  }),
  log: (o) =>
    o.only === 'containers'
      ? {
          shows: 'What happened to the Docker containers of a Linux host in the last 24 hours.',
          read: [
            'Updates, restarts and exits, newest at the bottom.',
            'Scroll with the mouse wheel to go back; the log returns to live after a while.',
          ],
        }
      : {
          shows: 'Events as they happen, typed out like a teletype.',
          read: [
            'Newest at the bottom. Alerts, state changes and notable moments are logged here.',
            'Bound to all stations, each line starts with the station\'s name.',
            'Scroll with the mouse wheel to go back; the log returns to live after a while.',
          ],
        },

  orbit: {
    shows: 'The service topology as a slowly turning constellation.',
    read: [
      'Each solid is a service: its size is its load, its colour the worst state among its hosts.',
      'The small satellites around a service are its hosts.',
      'Packets fly along the call links, denser where there is more traffic. Packets into an unhealthy service glow in its colour.',
    ],
  },
  fleet: {
    shows: 'Every node\'s latency over the last three minutes, one faint strand each.',
    read: [
      'A healthy fleet is a tight bundle. A sick node peels away and turns amber.',
      'The bright strand is the cluster P50.',
      'The column on the right is how latency is spread across the nodes right now.',
    ],
  },
  pipeline: {
    shows: 'Requests flowing through the serving stages, and how long each stage takes.',
    read: [
      'Particles slow down in a stage that takes more than its usual share of latency, so a choking stage builds a queue and glows.',
      'Failed requests drop out of the stream in orange.',
    ],
  },
  slices: {
    shows: 'The shape of the fleet\'s latency at six moments: 10 min, 5 min, 2 min, 60 s and 10 s ago, and now.',
    read: [
      'In each frame, the angle is the node and the distance from the centre is its latency.',
      'Compare the frames to see how the fleet changed shape over the last ten minutes.',
      'The timeline below marks every logged event in that window.',
    ],
  },
  rules: {
    shows: 'The caution and warning rules behind the alarm lamp.',
    read: [
      'One line per rule: what it watches (latency, error rate, saturation, nodes, data age…), the current value, the limit and a flag.',
      'The flag reads NOM, WARN in amber or CRIT in orange. The count at the top is how many rules are nominal.',
    ],
  },
  trace: {
    shows: 'A sample of recent requests, broken into their stages.',
    read: [
      'Newest at the bottom: time, route, status code, duration and the node that served it.',
      'A 4xx status is amber, a 5xx orange; a duration past the warn limit is amber.',
    ],
  },

  radar: {
    shows: 'Every endpoint as a contact on a radar scope. The range is its headroom to its SLO.',
    read: [
      'A contact at the rim is idle. On the amber ring it is at 75 % of its limit; on the orange ring it is at its SLO (P95 latency or error budget, whichever is closer).',
      'The beam paints each contact as it passes; the fading echoes behind it show which way it is heading.',
      'A dim LOW contact has too little traffic to judge and keeps its last range.',
    ],
  },
  ground: {
    shows: 'Where the traffic comes from, on a world map.',
    read: [
      'Each client region sends packets along a great-circle arc to the station, denser for more requests.',
      'The lit land is the day side of the planet.',
      'The bright cursor is the centre of all traffic; its trail over four hours drifts west as the working day moves around the world.',
    ],
  },
  contacts: {
    shows: 'The radar\'s endpoints as a table, in bearing order.',
    read: [
      'Each line: bearing on the radar, route, requests per second, P95 latency, its SLO, and how close it is to its limit.',
      'Amber is past 75 % of a limit; orange is at it. LOW means too little traffic to judge.',
    ],
  },
  containers: {
    shows: 'A Linux host\'s Docker containers, grouped by Compose project.',
    read: [
      'A project line carries the worst state of its containers.',
      'Each container: lamp, name, uptime (or why it is not running), restarts, CPU and memory.',
      'Version mark: ✓ current, L pulled but not yet recreated, R newer image in the registry, blank unknown.',
      'Scroll with the mouse wheel when the list is longer than the screen.',
    ],
  },
  origins: {
    shows: 'The client regions, largest share of traffic first.',
    read: [
      'Each line: route, region, share of requests, requests per second, round-trip time, error rate and route state.',
      'The state reads NOM, DEG (degraded, amber) or LOST (orange).',
    ],
  },

  spectrum: {
    shows: 'Repeating patterns in P50 latency, by how often they repeat.',
    read: [
      'Long periods are on the left, short ones on the right.',
      'The dim trace is the last 4 hours (the reference); the bright trace is the last 10 minutes, redrawn by the sweeping cursor.',
      'A scheduled job shows as a comb: a peak at its period plus its harmonics. Confirmed rhythms get a marker; a new one is amber.',
    ],
  },
  waterfall: {
    shows: 'The spectrum over time: each row is the spectrum of the 30 minutes before it, one row every 30 s.',
    read: [
      'The top row is live. Older rows scroll down, four hours deep.',
      'A steady rhythm draws a vertical line; a job that starts or stops makes a line begin or end.',
      'An incident or a burst of spikes is a bright horizontal smear across all periods.',
    ],
  },
  xy: {
    shows: 'Latency (up) against load (across), like an oscilloscope in X-Y mode.',
    read: [
      'The faint cloud is the last four hours. The dotted line is the typical latency at each load, with its 90th-percentile edge above.',
      'The beam traces the last three minutes.',
      'While the beam rides the curve, latency is explained by load. When it lifts off, something else is slowing requests down: the earliest honest sign of trouble.',
    ],
  },
  correlator: {
    shows: 'Which signals move together over the last 10 minutes, compared with their 4-hour habit.',
    read: [
      'A filled dot is a positive correlation, a ring a negative one; the size is the strength.',
      'A cell turns amber when a pair behaves differently from its habit.',
      'The list on the right names the pairs that changed most.',
    ],
  },
  rhythms: {
    shows: 'Scheduled behaviour the analyser has found, strongest first.',
    read: [
      'Each line: the period, its folded profile (one cycle, averaged over four hours), the amplitude, the next peak and a countdown.',
      'The last column names the signals it was found in. A rhythm that began recently is NEW, in amber, with its start time.',
    ],
  },

  dial: {
    shows: 'Seven days of P50 latency on a 24-hour clock face.',
    read: [
      'Midnight is at the top and the day runs clockwise. Today is the outer ring, written by the hand; the oldest day is by the hub.',
      'Brightness is latency. Amber and orange mark minutes that were degraded or in an incident.',
      'Daily habits line up as spokes across the rings; a day that went differently stands out as a ring.',
    ],
  },
  heatmap: {
    shows: 'The typical P50 latency for every weekday and hour, from the last 30 days.',
    read: [
      'Brightness runs from the quietest slot to the busiest, so busy afternoons, quiet weekends and batch jobs show.',
      'An orange square grows with how often that slot was in an incident.',
      'The strips at the right and bottom are the averages per weekday and per hour. The framed cell is now.',
    ],
  },
  budget: {
    shows: 'The error budget as a fuel tank.',
    read: [
      'Full is the whole budget for the SLO window: the share of requests allowed to fail.',
      'The level is what is left after the failures in that window.',
      'Bubbles rise while it burns faster than it refills; the readout projects when the tank runs dry at the 6-hour burn rate.',
    ],
  },
  burn: {
    shows: 'How fast the error budget is being spent over the last 24 hours.',
    read: [
      '1× is the rate that would use up the budget exactly over the window.',
      'Three traces: 6 h (heavy), 1 h, and 5 min (light and nervous).',
      'The dashed lines are the alert rates. An alert lamp needs both a long and a short window above its rate, so a brief spike does not page anyone.',
    ],
  },
  logbook: {
    shows: 'Every incident of the last 30 days, newest first.',
    read: [
      'Each line: when it started, how long it lasted, how bad it got and what it cost in error budget.',
      'The header keeps score: incidents in the last day and week, mean time to recover, mean time between incidents and time since the last one.',
    ],
  },

  stationBoard: {
    shows: 'One large lamp per station.',
    read: [
      'The fill is the station\'s saturation; the colour is its state.',
      'Warn breathes, crit blinks, and a STALE station (no recent reading) goes dark and is struck through.',
      'Below each name: its P50 latency and requests per second.',
    ],
  },
  stationRadar: {
    shows: 'Every station as a contact on a radar scope. The range is its headroom to its crit limits.',
    read: [
      'Headroom is the worst of P50 against crit, error rate and saturation, so the orange ring means "at a crit limit".',
      'The colour is the station\'s state. A STALE station keeps its last echo, dimmed and crossed out.',
    ],
  },
  stationStrands: {
    shows: 'Every station\'s P50 latency over the last three minutes, as a share of its own crit limit.',
    read: [
      'Stations on different scales share one axis: the orange line is "at crit" for all of them.',
      'A strand that crosses its warn line is named at its tip. The list on the right has the stations nearest crit.',
      'A STALE station\'s strand stops short of now.',
    ],
  },
  stationLog: {
    shows: 'Every station\'s events on one teletype.',
    read: ['Newest at the bottom; each line starts with the station\'s name.', 'Scroll with the mouse wheel to go back; the log returns to live after a while.'],
  },
});

// The card for a panel type with its resolved options, or null.
export function panelHelp(type, options = {}) {
  const h = HELP[type];
  return typeof h === 'function' ? h(options) : (h ?? null);
}
