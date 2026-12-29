import type { DemoTopic } from './vectors.ts';

export interface DemoFeedSpec {
  key: string;
  title: string;
  url: string;
  siteUrl: string;
  folder: string;
  folderOrder: number;
  personal?: boolean;
  ended?: boolean;
  health: 'healthy' | 'failing' | 'dead';
  lastError?: string;
  lastStatus?: number | null;
  consecutiveErrors?: number;
}

export interface DemoCommentSpec {
  id: string;
  author: string;
  text: string;
  parentId?: string;
}

export interface DemoStorySpec {
  slug: string;
  section: 'Hacker News' | 'Science' | 'Open source' | 'Cities' | 'Policy' | 'Newsletters' | 'Reddit';
  sourceKey: string;
  title: string;
  url: string;
  topic: DemoTopic;
  secondaryTopic?: DemoTopic;
  /** Published hour (0..22) on the edition day in UTC. */
  hour: number;
  /** For HN / Reddit engagement. */
  points?: number;
  commentsCount?: number;
  hnRank?: number;
  /** Newsletter sender name & email handle. */
  senderName?: string;
  senderHandle?: string;
  /** Reddit subreddit & permalink. */
  subreddit?: string;
  permalink?: string;
  /** Summary enrichment; omit for "no summary" stories. */
  summary?: string;
  keyPoints?: string[];
  oneLine?: string;
  /** Set true to simulate a failed article_text fetch (HTTP 403) -> not_ready. */
  fetchFailed?: boolean;
  /** Set true to mark the article_text as recovered via Internet Archive ("archived copy"). */
  archived?: boolean;
  /** Comments & discussion summary (HN / Reddit). */
  comments?: DemoCommentSpec[];
  discussion?: {
    narrative: string;
    themes: string[];
    pushback: string;
    corrections: string;
    quotes: Array<{ author: string; text: string; commentId: string }>;
  };
  /** Optional explicit vector override (used for meaning/judged grouping pairs). */
  customVec?: number[];
  /** Optional pair key for pre-seeding story_pair_answer. */
  judgedPairId?: string;
  /** Link-digest newsletter entries (only for digest issues). */
  digestIssueId?: string;
  digestIndex?: number;
}

export interface DemoSocialPostSpec {
  id: string;
  network: 'bluesky' | 'mastodon';
  feedKey: string;
  handle: string;
  name: string;
  url: string;
  text: string;
  quotable: boolean;
  sensitive?: boolean;
  engagement: number;
  topic: DemoTopic;
  /** Match to a story slug (for reactions), or topic group key (for clusters/topics). */
  storySlug?: string;
  matchMethod?: 'link' | 'meaning' | 'inherited';
  clusterKey?: string;
}

export interface DemoReactionSpec {
  storySlug: string;
  reactions: Array<{
    network: 'bluesky' | 'mastodon';
    gist: string;
    stance: 'supportive' | 'skeptical' | 'mocking' | 'mixed' | 'informational';
    quotePostIds: string[];
  }>;
}

export interface DemoSocialTopicSpec {
  key: string;
  title: string;
  summary: string;
  topic: DemoTopic;
  linkPostIds: string[];
}

export interface DemoDayPlan {
  dayOffset: number; // -4 .. 0 (0 = today)
  stories: DemoStorySpec[];
  socialPosts: DemoSocialPostSpec[];
  reactions: DemoReactionSpec[];
  socialTopics: DemoSocialTopicSpec[];
  openingSummary: string;
  /** Pre-seeded model grouping decisions for pairs in the uncertain band. */
  judgedPairs: Array<{ slugA: string; slugB: string; answer: boolean }>;
}

/** Subscribed feeds across four folders, covering healthy, failing, dead, personal, and unsubscribed states. */
export const DEMO_FEEDS: readonly DemoFeedSpec[] = [
  {
    key: 'feed:meridian-science',
    title: 'Meridian Science',
    url: 'https://meridian-science.example/feed.xml',
    siteUrl: 'https://meridian-science.example',
    folder: 'Science',
    folderOrder: 0,
    health: 'healthy',
  },
  {
    key: 'feed:tidewater-notes',
    title: 'Tidewater Field Notes',
    url: 'https://tidewater-notes.example/atom.xml',
    siteUrl: 'https://tidewater-notes.example',
    folder: 'Science',
    folderOrder: 0,
    health: 'healthy',
  },
  {
    key: 'feed:boreal-observatory',
    title: 'Boreal Observatory Journal',
    url: 'https://boreal-observatory.example/rss.xml',
    siteUrl: 'https://boreal-observatory.example',
    folder: 'Science',
    folderOrder: 0,
    health: 'failing',
    consecutiveErrors: 3,
    lastStatus: null,
    lastError: 'timed out after 15s',
  },
  {
    key: 'feed:kernel-loom',
    title: 'Kernel & Loom',
    url: 'https://kernel-loom.example/feed.xml',
    siteUrl: 'https://kernel-loom.example',
    folder: 'Open source',
    folderOrder: 1,
    health: 'healthy',
  },
  {
    key: 'feed:patchwork-dispatch',
    title: 'Patchwork Dispatch',
    url: 'https://patchwork-dispatch.example/rss.xml',
    siteUrl: 'https://patchwork-dispatch.example',
    folder: 'Open source',
    folderOrder: 1,
    health: 'healthy',
  },
  {
    key: 'feed:copperwire-labs',
    title: 'Copperwire Labs (member feed)',
    url: 'https://copperwire-labs.example/atom.xml?token=demo_private_feed_key_91&tier=supporter',
    siteUrl: 'https://copperwire-labs.example',
    folder: 'Open source',
    folderOrder: 1,
    personal: true,
    health: 'healthy',
  },
  {
    key: 'feed:harbor-ledger',
    title: 'Harbor Ledger',
    url: 'https://harbor-ledger.example/feed.xml',
    siteUrl: 'https://harbor-ledger.example',
    folder: 'Cities',
    folderOrder: 2,
    health: 'healthy',
  },
  {
    key: 'feed:rail-ferry',
    title: 'Rail & Ferry Gazette',
    url: 'https://rail-ferry.example/rss.xml',
    siteUrl: 'https://rail-ferry.example',
    folder: 'Cities',
    folderOrder: 2,
    health: 'healthy',
  },
  {
    key: 'feed:old-dockyards',
    title: 'Old Dockyards Weekly',
    url: 'https://old-dockyards.example/feed.xml',
    siteUrl: 'https://old-dockyards.example',
    folder: 'Cities',
    folderOrder: 2,
    health: 'dead',
    consecutiveErrors: 12,
    lastStatus: 410,
    lastError: 'gone (HTTP 410)',
  },
  {
    key: 'feed:civic-docket',
    title: 'Civic Docket',
    url: 'https://civic-docket.example/feed.xml',
    siteUrl: 'https://civic-docket.example',
    folder: 'Policy',
    folderOrder: 3,
    health: 'healthy',
  },
  {
    key: 'feed:northbridge-policy',
    title: 'Northbridge Policy Review',
    url: 'https://northbridge-policy.example/atom.xml',
    siteUrl: 'https://northbridge-policy.example',
    folder: 'Policy',
    folderOrder: 3,
    health: 'healthy',
  },
  {
    key: 'feed:signal-static',
    title: 'Signal & Static Archive',
    url: 'https://signal-static.example/feed.xml',
    siteUrl: 'https://signal-static.example',
    folder: 'Open source',
    folderOrder: 1,
    ended: true,
    health: 'healthy',
  },
];

interface PoolEntry {
  section: DemoStorySpec['section'];
  sourceKey: string;
  domain: string;
  topic: DemoTopic;
  secondaryTopic?: DemoTopic;
  title: string;
  oneLine: string;
  summary: string;
  senderName?: string;
  senderHandle?: string;
  subreddit?: string;
}

/**
 * Curated bank of original stories used to fill out realistic daily candidate pools
 * (60-90 stories/day across all 7 sections) without generic placeholder copy.
 */
const BACKGROUND_BANK: readonly PoolEntry[] = [
  // Hacker News candidates
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'kernel-notes.example', topic: 'compilers-os',
    title: 'Writing a deterministic page cache for embedded flash storage',
    oneLine: 'A bounded-memory page cache cuts tail write latency in half on worn microSD cards.',
    summary: 'An embedded systems maintainer details a 1,400-line C page cache built for industrial loggers running on consumer flash cards. By batching metadata journals to erase-block boundaries and refusing speculative read-ahead under write pressure, the cache trims p99 flush times from 420 milliseconds to 180 milliseconds across two years of field telemetry.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'bench-archive.example', topic: 'compilers-os',
    title: 'Why our binary serialization format stopped using varints',
    oneLine: 'Fixed-width little-endian headers simplified SIMD decoding and shrank cold-start CPU time by 38%.',
    summary: 'After profiling a log-compaction daemon, the maintainers replaced variable-length integers with aligned 32-bit headers and prefix-summed offsets. Wire size grew by four percent before zstd compression and by less than half a percent afterwards, while branch mispredictions during index scans disappeared.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'solder-bench.example', topic: 'hardware-repair',
    title: 'Open-source firmware for ten-year-old laboratory power supplies',
    oneLine: 'A drop-in microcontroller board restores calibration and USB logging to discontinued bench units.',
    summary: 'Volunteers reverse-engineered the front-panel ribbon interface of a widely used dual-channel bench supply whose vendor closed in 2019. Their open-hardware controller board plugs into the existing header, adds isolated serial telemetry, and preserves the analog output stage that technicians prefer over modern switching designs.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'kilowatt-lab.example', topic: 'grid-storage',
    title: 'Thermal sand batteries heat a municipal swimming hall through December',
    oneLine: 'A 12-megawatt-hour silicate silo absorbs overnight wind surpluses and cuts boiler gas use by 74%.',
    summary: 'Engineers in a coastal town published full winter meter readings from their insulated crushed-stone heat store. Charged during negative-price wind hours at 540 degrees Celsius, the silo supplies steady 68-degree loop water to both the swimming hall and an adjacent school with under six percent weekly standing loss.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'transit-maps.example', topic: 'transit-rail',
    title: 'Show HN: Open timetable validator for GTFS ferry and rail transfers',
    oneLine: 'A command-line linter flags impossible platform transfer times and broken holiday calendars.',
    summary: 'Built after a rider missed three winter ferries due to a stale calendar exception, the tool loads regional GTFS bundles and tests every advertised transfer against real walking distances. Twelve small transit agencies have already used its HTML report to fix silent schedule gaps.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'optics-field.example', topic: 'astronomy-optics',
    title: 'Building a 14-inch Dobsonian mirror grinder from salvaged treadmill motors',
    oneLine: 'Closed-loop optical encoders let a backyard workshop figure parabolic glass to a tenth of a wave.',
    summary: 'An amateur telescope maker documents twelve weeks of grinding, pitch-lap polishing, and Foucault interferometry using a homemade rotating table driven by surplus motor controllers. The build log includes complete CAD files, grit schedules, and software for extracting Zernike terms from phone-camera Ronchigrams.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'estuary-hydro.example', topic: 'water-infra',
    title: 'Acoustic leak detection along 90 kilometres of cast-iron water mains',
    oneLine: 'Battery-powered hydrophones clipped to hydrant valves pinpointed 19 hidden leaks in six weeks.',
    summary: 'A regional water board deployed low-power acoustic loggers that wake for ninety seconds at 3 a.m. and cross-correlate pipe noise between adjacent valves. Repairing the nineteen leaks recovered an estimated 1.4 million litres per day, paying back the sensor hardware within four months.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'field-crops.example', topic: 'agri-sensors',
    title: 'LoRaWAN soil moisture nodes running five winters on a single lithium cell',
    oneLine: 'Capacitive probes potted in marine epoxy survived freeze-thaw cycles across forty orchard blocks.',
    summary: 'An agricultural cooperative open-sourced the schematic and sleep scheduler for its orchard telemetry nodes. By transmitting hourly deltas only when soil tension shifts by more than two kilopascals, the fleet averaged nine microamps in deep sleep and required zero mid-season battery swaps.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'civic-code.example', topic: 'public-libraries',
    title: 'How a rural county digitized 80,000 land-survey ledgers with two overhead cameras',
    oneLine: 'A foot-pedal cradle and open OCR pipeline made nineteenth-century parcel maps searchable offline.',
    summary: 'Facing a vendor quote that exceeded its annual budget, a county records clerk partnered with local retirees to construct a plywood book cradle with dual mirrorless cameras. Pages are deskewed automatically and published as plain DjVu and searchable PDFs with no paywall.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'gadget-parade.example', topic: 'gadget-hype',
    title: 'LuxeToast Pro unveils a $499 Wi-Fi toaster with a monthly crumb-alert subscription',
    oneLine: 'The flagship kitchen appliance pairs a touchscreen bezel with cloud-hosted browning profiles.',
    summary: 'Consumer electronics brand LuxeToast announced a brushed-titanium smart toaster that requires an active cloud membership to unlock sourdough and bagel presets. Early hands-on demos praised the anodized dial while noting the unit refuses firmware updates if the companion app is uninstalled.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'wearable-buzz.example', topic: 'gadget-hype',
    title: 'HaloBand Ultra adds a subscription tier for luxury sleep-score badges',
    oneLine: 'The fourth-generation smart ring moves historical trend charts behind a $19 monthly club.',
    summary: 'Following a celebrity launch stream, HaloBand revealed its ceramic-coated wearable alongside an invitation-only wellness club. Reviewers highlighted the thinner charging puck, though existing owners noted that raw heart-rate export now requires the premium subscription.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'token-watch.example', topic: 'crypto-hype',
    title: 'Synthetic yield protocol pauses withdrawals after governance token flash vote',
    oneLine: 'A borrowed voting bloc passed a treasury redirect before delegates could respond.',
    summary: 'Contributors to a decentralized lending pool froze smart-contract vaults after an anonymous address rented enough governance tokens to clear quorum in twelve minutes. Token holders are debating a seven-day timelock and quorum floor.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'parser-craft.example', topic: 'compilers-os',
    title: 'Incremental type checking without a persistent language server',
    oneLine: 'Content-addressed module summaries keep CLI checks under 90 milliseconds on medium repositories.',
    summary: 'Rather than maintaining a gigabyte-sized resident daemon, a small compiler team stores compressed interface hashes in a single SQLite file inside the build directory. Cold CI builds and interactive editor checks share the exact same cache format and invalidation rules.',
  },
  {
    section: 'Hacker News', sourceKey: 'hn:front', domain: 'coastal-grid.example', topic: 'grid-storage',
    title: 'Bidirectional school-bus chargers shave evening peaks in three coastal districts',
    oneLine: 'Idle electric buses exported 1.8 megawatts back to neighborhood substations during cold snaps.',
    summary: 'A joint pilot between a municipal utility and a school transport authority discharged forty percent of parked bus packs between 5 p.m. and 8 p.m., then recharged them after midnight. Battery degradation remained within factory warranty bands after 210 cycles.',
  },

  // Science folder
  {
    section: 'Science', sourceKey: 'feed:meridian-science', domain: 'meridian-science.example', topic: 'marine-ecology',
    title: 'Autonomous drifting hydrophones map winter whale corridors past shipping lanes',
    oneLine: 'Passive acoustic gliders detected baleen vocalizations 40 kilometres closer to shore than aerial surveys.',
    summary: 'Oceanographers released six buoyancy-driven gliders along the outer shelf during storm season when survey aircraft cannot fly. Real-time satellite bursts alerted harbor pilots to slow container vessels by four knots through active feeding zones.',
  },
  {
    section: 'Science', sourceKey: 'feed:meridian-science', domain: 'meridian-science.example', topic: 'astronomy-optics',
    title: 'Stratospheric balloon coronagraph images dust rings around two nearby red dwarfs',
    oneLine: 'Forty-eight hours above 99% of Earth’s atmosphere delivered space-like contrast at a fraction of launch cost.',
    summary: 'Flying at 38 kilometres over the polar plateau, the stabilized two-metre mirror resolved debris belts previously blurred by ground-based seeing. The payload landed intact by parachute and is being refurbished for a southern-hemisphere flight next autumn.',
  },
  {
    section: 'Science', sourceKey: 'feed:meridian-science', domain: 'meridian-science.example', topic: 'agri-sensors',
    title: 'Perennial barley trials retain topsoil through back-to-back autumn gales',
    oneLine: 'Deep root mats cut sediment runoff by 68% compared with conventionally tilled winter plots.',
    summary: 'Agronomists monitoring twelve hillside test fields reported that third-year perennial barley lines yielded eighty-two percent of annual grain harvests while requiring a single light mowing instead of autumn plowing. Soil organic carbon rose measurably in the top twenty centimetres.',
  },
  {
    section: 'Science', sourceKey: 'feed:tidewater-notes', domain: 'tidewater-notes.example', topic: 'marine-ecology',
    title: 'Oyster reef breakwaters halve marsh-edge erosion after three storm seasons',
    oneLine: 'Recycled shell gabions trapped 14 centimetres of new silt behind exposed tidal flats.',
    summary: 'Biologists surveying restored intertidal reefs recorded both lower wave energy and a fourfold rebound in juvenile crab density. The reefs required zero heavy concrete and were assembled by local crews during spring low tides.',
  },
  {
    section: 'Science', sourceKey: 'feed:tidewater-notes', domain: 'tidewater-notes.example', topic: 'water-infra',
    title: 'Salt-marsh piezometers trace brackish intrusion inland after dry summers',
    oneLine: 'A dense transect of shallow wells reveals how tidal creeks recharge coastal aquifers.',
    summary: 'Hydrologists installed forty stainless-steel pressure transducers across a working farming estuary. Data logged every fifteen minutes shows that restoring a single blocked tide gate slowed saline seepage into nearby irrigation wells by nearly a third.',
  },
  {
    section: 'Science', sourceKey: 'feed:tidewater-notes', domain: 'tidewater-notes.example', topic: 'marine-ecology',
    title: 'Cold-seep mussel beds host unexpected nitrogen-fixing symbionts',
    oneLine: 'Gene sequencing of gill bacteria explains how deep-shelf colonies thrive without surface plankton.',
    summary: 'Samples collected at 600 metres depth show that symbiotic bacteria convert dissolved nitrogen gas directly inside mussel tissues. The finding revises nutrient budgets for continental-slope ecosystems previously assumed to depend solely on sinking organic matter.',
  },
  {
    section: 'Science', sourceKey: 'feed:meridian-science', domain: 'meridian-science.example', topic: 'astronomy-optics',
    title: 'Low-expansion glass-ceramic segments pass cryo-vacuum tests for mountain array',
    oneLine: 'Eighteen hexagonal blanks held nanometer surface figures across a 70-degree thermal swing.',
    summary: 'Optical engineers completed interferometric verification of the first production mirror batch for a mid-latitude survey telescope. Active back-plane actuators corrected residual gravity sag in under four milliseconds.',
  },
  {
    section: 'Science', sourceKey: 'feed:tidewater-notes', domain: 'tidewater-notes.example', topic: 'agri-sensors',
    title: 'Waste heat from coastal desalination plants warms winter glasshouse tomatoes',
    oneLine: 'Closed-loop brine heat exchangers replace natural gas heaters during frosty nights.',
    summary: 'A horticultural station adjacent to a reverse-osmosis plant routed warm discharge streams through titanium plate exchangers. Growers maintained 18-degree greenhouse nights while lowering discharge plume temperatures before returning water to the bay.',
  },
  {
    section: 'Science', sourceKey: 'feed:meridian-science', domain: 'meridian-science.example', topic: 'water-infra',
    title: 'Biochar stormwater trenches capture 84% of tyre-wear runoff on bridge ramps',
    oneLine: 'Wood-char media beds filter rubber particles and heavy metals before drains reach salmon streams.',
    summary: 'Two years of storm-event sampling along an arterial highway overpass show that engineered wood-biochar trenches remove toxic vulcanization additives without clogging. Maintenance crews replaced only the top five centimetres of mulch after eighteen months.',
  },

  // Open source folder
  {
    section: 'Open source', sourceKey: 'feed:kernel-loom', domain: 'kernel-loom.example', topic: 'compilers-os',
    title: 'Reproducible initramfs images in 120 lines of POSIX shell',
    oneLine: 'Normalized timestamps, sorted cpio entries, and pinned static userland builds yield bit-identical boot images.',
    summary: 'A distribution maintainer walks through eliminating nondeterminism from Linux boot archives. Stripping filesystem inode ordering and clamping mtimes to the source commit epoch lets independent builders verify kernel updates with a single SHA-256 check.',
  },
  {
    section: 'Open source', sourceKey: 'feed:kernel-loom', domain: 'kernel-loom.example', topic: 'compilers-os',
    title: 'Debugging a subtle lock inversion in a user-space FUSE archive driver',
    oneLine: 'Kernel readahead threads deadlocked against directory-cache eviction under heavy parallel tar runs.',
    summary: 'Using eBPF stack histograms and a deterministic replay harness, contributors isolated a rare freeze triggered only when thousands of small files were read concurrently. Splitting the inode table lock into per-bucket reader-writer locks removed the stall and doubled throughput.',
  },
  {
    section: 'Open source', sourceKey: 'feed:patchwork-dispatch', domain: 'patchwork-dispatch.example', topic: 'hardware-repair',
    title: 'Open-source battery management firmware revives retired e-bike packs',
    oneLine: 'Inspectable cell-balancing tables replace locked vendor controllers that brick packs on a single bad cell.',
    summary: 'Repair collectives published drop-in replacement firmware for three common 36-volt pack architectures. Technicians can now replace individual fatigued cells, recalibrate capacity curves, and view per-group impedance over an isolated UART header.',
  },
  {
    section: 'Open source', sourceKey: 'feed:patchwork-dispatch', domain: 'patchwork-dispatch.example', topic: 'compilers-os',
    title: 'Why our mail-archive search engine moved back to plain trigram indexes',
    oneLine: 'A compact on-disk trigram index serves phrase queries across four million messages in 18 milliseconds.',
    summary: 'After struggling with memory spikes in a distributed search cluster, maintainers of a mailing-list mirror rewrote search around immutable trigram postings mapped with mmap. Peak RAM usage fell from 14 gigabytes to 320 megabytes on a single modest server.',
  },
  {
    section: 'Open source', sourceKey: 'feed:copperwire-labs', domain: 'copperwire-labs.example', topic: 'hardware-repair',
    title: 'Field notes from porting an open bootloader to an industrial thermal printer',
    oneLine: 'Removing signed-ribbon checks lets clinics and warehouses use standard thermal paper rolls.',
    summary: 'Copperwire Labs details its JTAG dump and clean-room bootloader port for a widely deployed label printer. The printer now accepts plain ESC/POS commands over Ethernet without phoning home to a defunct license server.',
  },
  {
    section: 'Open source', sourceKey: 'feed:copperwire-labs', domain: 'copperwire-labs.example', topic: 'compilers-os',
    title: 'Minimal crash-safe key-value stores compared under sudden power loss',
    oneLine: 'A hardware relay rig cut power 5,000 times to test fsync discipline across six embedded engines.',
    summary: 'Using a scripted USB power switch and real consumer SSDs, researchers tested six popular embedded databases for silent corruption after unannounced power cuts. Two engines lost committed transactions when write barriers were misconfigured by default.',
  },
  {
    section: 'Open source', sourceKey: 'feed:patchwork-dispatch', domain: 'patchwork-dispatch.example', topic: 'public-libraries',
    title: 'Offline-first OPAC catalog software built for volunteer neighborhood libraries',
    oneLine: 'Barcode checkouts sync over local Wi-Fi and export clean MARC records without cloud hosting fees.',
    summary: 'Designed for tool libraries and community reading rooms with unreliable internet, the single-binary web application runs on a spare mini-PC. Volunteers can catalog donations with any USB scanner and print overdue slips locally.',
  },
  {
    section: 'Open source', sourceKey: 'feed:kernel-loom', domain: 'kernel-loom.example', topic: 'privacy-policy',
    title: 'Auditing reproducible builds for municipal election-tally PDF generators',
    oneLine: 'Deterministic font subsetting removes hidden metadata that previously broke independent checksum verification.',
    summary: 'Civic technologists reviewed open-source reporting scripts used by county boards to publish precinct results. Pinning PDF stream compression and stripping build-host font paths allowed third-party observers to confirm published tables byte for byte.',
  },
  {
    section: 'Open source', sourceKey: 'feed:copperwire-labs', domain: 'copperwire-labs.example', topic: 'gadget-hype',
    title: 'Hands-on with the $799 smart mirror that streams curated posture reminders',
    oneLine: 'A glossy anodized frame hides a proprietary Android fork and mandatory $29 monthly coaching plan.',
    summary: 'We tore down the latest luxury smart fitness mirror to inspect its camera shutter and local network traffic. Even basic clock widgets stopped rendering when outbound cloud telemetry domains were blocked at the router.',
  },

  // Cities folder
  {
    section: 'Cities', sourceKey: 'feed:harbor-ledger', domain: 'harbor-ledger.example', topic: 'transit-rail',
    title: 'Signal priority cuts crosstown bus bunching by 31% on the Elm Street corridor',
    oneLine: 'Transponders hold green lights for up to eight seconds when coaches fall behind timetable.',
    summary: 'Six months after activating adaptive transit signal priority at twenty-four intersections, the municipal transit agency reported steadier headways and a nine-percent ridership gain. Cross-street pedestrian wait times stayed unchanged because phases shorten only unused left-turn arrows.',
  },
  {
    section: 'Cities', sourceKey: 'feed:harbor-ledger', domain: 'harbor-ledger.example', topic: 'water-infra',
    title: 'Converted rail-yard retention basins hold back a 50-year winter rainstorm',
    oneLine: 'Three hectares of terraced wetlands kept downtown basements dry during 110 millimetres of rain.',
    summary: 'Completed in October on former freight sidings, the stepped stormwater park absorbed peak runoff that previously overwhelmed combined sewers. Walking boardwalks above the basin reopened within twelve hours as sluice gates slowly drained the pools into the river.',
  },
  {
    section: 'Cities', sourceKey: 'feed:harbor-ledger', domain: 'harbor-ledger.example', topic: 'public-libraries',
    title: 'Branch libraries extend evening hours and add quiet repair tables',
    oneLine: 'Six neighborhood branches now stay open until 9 p.m. with sewing machines and soldering irons on loan.',
    summary: 'Following a pilot that doubled after-work attendance, the city library board funded evening staffing across six districts. Residents can reserve multimeter kits, bookbinding presses, and quiet study booths with a standard library card.',
  },
  {
    section: 'Cities', sourceKey: 'feed:rail-ferry', domain: 'rail-ferry.example', topic: 'transit-rail',
    title: 'Level-boarding platform humps speed commuter-train dwell times by 22 seconds',
    oneLine: 'Modular precast concrete pads align doorways for wheelchairs, strollers, and rolling bikes.',
    summary: 'Rather than waiting a decade for full station rebuilds, the regional rail operator installed thirty-metre raised boarding zones at eleven suburban stops. Conductors no longer deploy manual bridge plates on every trip, recovering four minutes across the peak run.',
  },
  {
    section: 'Cities', sourceKey: 'feed:rail-ferry', domain: 'rail-ferry.example', topic: 'transit-rail',
    title: 'All-electric passenger catamarans complete first icy-fjord operating month',
    oneLine: 'Automated shore-side megawatt plugs top up hull batteries during 9-minute dock turnarounds.',
    summary: 'Operators of the North Sound crossing released energy logs showing 99.4 percent schedule reliability despite sub-zero winds. Cabin heating draws from a dedicated thermal buffer charged alongside the main propulsion pack while passengers disembark.',
  },
  {
    section: 'Cities', sourceKey: 'feed:rail-ferry', domain: 'rail-ferry.example', topic: 'grid-storage',
    title: 'Subway regenerative braking feeds a 4-megawatt flywheel bank under Central Junction',
    oneLine: 'Captured train braking energy powers station escalators and smooths traction voltage sags.',
    summary: 'Engineers commissioned six carbon-fibre flywheels inside an unused subterranean transformer vault. Each arriving train spins the rotors up within twenty seconds, returning stored kinetic energy as the next train accelerates out of the platform.',
  },
  {
    section: 'Cities', sourceKey: 'feed:harbor-ledger', domain: 'harbor-ledger.example', topic: 'grid-storage',
    title: 'District heat pumps tap treated wastewater mains to warm 1,800 apartments',
    oneLine: 'Year-round 16-degree effluent keeps heat-pump coefficients of performance above 4.1 in winter.',
    summary: 'A municipal housing cooperative partnered with the sewer utility to install twin heat exchangers alongside a trunk outfall. Tenants saw heating bills drop thirty-five percent compared with the ageing oil boilers the system replaced.',
  },
  {
    section: 'Cities', sourceKey: 'feed:rail-ferry', domain: 'rail-ferry.example', topic: 'water-infra',
    title: 'Permeable granite cobbles replace asphalt along three waterfront market lanes',
    oneLine: 'Open-jointed stone pavers drain cloudbursts into gravel cisterns that irrigate street lindens.',
    summary: 'Public works crews salvaged dressed granite setts from a decommissioned quay to repave three pedestrian lanes. Wheel-friendly smooth tracking strips run down the centre while permeable side channels eliminate winter puddles.',
  },

  // Policy folder
  {
    section: 'Policy', sourceKey: 'feed:civic-docket', domain: 'civic-docket.example', topic: 'privacy-policy',
    title: 'Regional transit authority bans third-party ad trackers inside fare-card apps',
    oneLine: 'New procurement rules require anonymous cash top-ups and zero behavioral SDKs.',
    summary: 'Under a binding charter amendment approved Tuesday, contractors building mobile ticketing software may collect only cryptographic trip tokens necessary for fare validation. Independent auditors will inspect binary builds prior to app-store publication.',
  },
  {
    section: 'Policy', sourceKey: 'feed:civic-docket', domain: 'civic-docket.example', topic: 'privacy-policy',
    title: 'Open-standards procurement rule requires public agencies to publish feed APIs',
    oneLine: 'Planning dockets, air-quality monitors, and council minutes must ship in plain RSS or Atom.',
    summary: 'A coalition of municipal clerks finalized a lightweight publishing baseline so residents do not need proprietary social-media accounts to receive storm warnings or zoning notices. Compliance begins with new portal contracts in July.',
  },
  {
    section: 'Policy', sourceKey: 'feed:northbridge-policy', domain: 'northbridge-policy.example', topic: 'grid-storage',
    title: 'Utilities commission simplifies interconnection for balcony plug-in solar kits',
    oneLine: 'Certified 800-watt micro-inverter kits now require only a one-page online notice.',
    summary: 'Regulators dropped engineering-study fees for small tenant-installed solar panels that plug into standard outdoor circuits with anti-islanding protection. Housing associations may no longer ban removable rail-mounted panels without a structural safety basis.',
  },
  {
    section: 'Policy', sourceKey: 'feed:northbridge-policy', domain: 'northbridge-policy.example', topic: 'hardware-repair',
    title: 'Public school districts adopt five-year spare-parts mandate for student laptops',
    oneLine: 'Tender scoring now awards extra points for socketed keyboards, standardized USB-C ports, and schematics.',
    summary: 'Fourteen regional school boards pooled purchasing power to require vendors to supply replacement screens and batteries at published ceiling prices for five years. Repair technicians estimate the rule will cut e-waste replacements in half.',
  },
  {
    section: 'Policy', sourceKey: 'feed:civic-docket', domain: 'civic-docket.example', topic: 'water-infra',
    title: 'Watershed compact sets transparent telemetry rules for agricultural river draws',
    oneLine: 'Open hourly weir-gauge feeds replace annual self-reported paper estimates.',
    summary: 'Upstream irrigation districts and downstream fisheries agreed to publish real-time intake flows on a public archive. During dry weeks, automated alerts give growers forty-eight hours notice before tiered conservation schedules take effect.',
  },
  {
    section: 'Policy', sourceKey: 'feed:northbridge-policy', domain: 'northbridge-policy.example', topic: 'public-libraries',
    title: 'Digital lending bill protects municipal libraries from expiring e-book leases',
    oneLine: 'Publishers offering titles to consumers must make perpetual library licenses available on fair terms.',
    summary: 'Draft legislation advancing out of committee would end metered e-book contracts that force public libraries to repurchase popular non-fiction every twenty-four checkouts. Library directors testified that licensing costs had tripled over five years.',
  },
  {
    section: 'Policy', sourceKey: 'feed:civic-docket', domain: 'civic-docket.example', topic: 'privacy-policy',
    title: 'City council requires public algorithmic impact sheets before deploying camera enforcement',
    oneLine: 'Vendors must disclose error rates across weather conditions and delete non-violation frames within an hour.',
    summary: 'The ordinance covers automated bus-lane and loading-zone cameras, mandating annual accuracy audits by an independent university lab. Raw license-plate logs cannot be shared with commercial data brokers or outside agencies without a warrant.',
  },

  // Newsletters
  {
    section: 'Newsletters', sourceKey: 'newsletters', domain: 'morning-ledger.example', topic: 'grid-storage',
    senderName: 'The Morning Ledger', senderHandle: 'editor@morning-ledger.example',
    title: 'Why distribution-level batteries are outpacing new transmission lines',
    oneLine: 'Substation-sited iron-air and LFP banks defer transformer upgrades by five to eight years.',
    summary: 'In this week’s issue of The Morning Ledger, we examine three regional grid operators that chose modest substation batteries over controversial overhead transmission corridors. Permitting took eleven months instead of seven years, and local voltage regulation improved immediately.',
  },
  {
    section: 'Newsletters', sourceKey: 'newsletters', domain: 'grid-kilowatt.example', topic: 'water-infra',
    senderName: 'Grid & Kilowatt', senderHandle: 'brief@grid-kilowatt.example',
    title: 'Pumped hydro in flooded slate quarries: engineering notes from three sites',
    oneLine: 'Abandoned open-pit basins offer ready-made head height without damming live rivers.',
    summary: 'Grid & Kilowatt reviews geotechnical surveys from three disused quarry reservoirs being evaluated for closed-loop pumped storage. Wall stability and lining costs remain decisive, yet proximity to existing industrial substations trims connection spending sharply.',
  },
  {
    section: 'Newsletters', sourceKey: 'newsletters', domain: 'quiet-streets.example', topic: 'transit-rail',
    senderName: 'Quiet Streets Letter', senderHandle: 'desk@quiet-streets.example',
    title: 'Small-town night trains: what makes an overnight regional service pay its way',
    oneLine: 'Shared daytime rolling stock and simple couchette pricing keep operating subsidies low.',
    summary: 'Quiet Streets Letter compares four revived regional overnight routes linking coastal ports with inland university towns. Services that prioritized clean two-berth compartments and reliable 7 a.m. arrivals filled over eighty percent of beds midweek.',
  },
  {
    section: 'Newsletters', sourceKey: 'newsletters', domain: 'morning-ledger.example', topic: 'public-libraries',
    senderName: 'The Morning Ledger', senderHandle: 'editor@morning-ledger.example',
    title: 'How cooperative print shops are keeping local weekly papers solvent',
    oneLine: 'Six independent weeklies share one offset press, a bookkeeper, and an archive server.',
    summary: 'Consolidating back-office print production while keeping separate newsrooms cut paper and distribution overhead by nearly forty percent. Subscribers receive both the Thursday print broadsheet and an ad-free Atom feed.',
  },
  {
    section: 'Newsletters', sourceKey: 'newsletters', domain: 'quiet-streets.example', topic: 'gadget-hype',
    senderName: 'Quiet Streets Letter', senderHandle: 'desk@quiet-streets.example',
    title: 'Smart-home doorbell brands push new AI porch-commentary subscriptions',
    oneLine: 'Monthly camera plans double in price to bundle verbose cloud-generated package narratives.',
    summary: 'Several connected-home hardware makers announced higher renewal pricing tied to conversational alert summaries. Consumer advocates pointed out that local RTSP recording remains disabled on the entry models.',
  },

  // Reddit captures
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'hardware-repair',
    subreddit: 'repaircraft',
    title: 'Replaced the swollen battery and cracked hinge on a 2018 workstation — full parts log',
    oneLine: 'Thirty-eight dollars in third-party brass inserts and fresh thermal pads brought fan noise down 9 dB.',
    summary: 'A step-by-step repair report documenting epoxy-set brass standoffs, cleaning caked radiator fins, and recalibrating the charge controller on a seven-year-old portable workstation. Readers shared compatible hinge part numbers and torque specs.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'compilers-os',
    subreddit: 'selfhostednotes',
    title: 'Two years running family photos, feeds, and mail on a fanless 15-watt mini server',
    oneLine: 'A mirrored NVMe box with nightly off-site encrypted snapshots cost $14 a year in electricity.',
    summary: 'The poster walks through power measurements, checksum scrub schedules, and how automated weekly restore drills caught a silent backup-key typo before it mattered. Commenters compared UPS sizing and quiet passively cooled enclosures.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'transit-rail',
    subreddit: 'transitcraft',
    title: 'Photographed every new bike-ramp gutter added to our regional rail staircases this autumn',
    oneLine: 'Brushed-steel runnels set 18 cm off the wall clear wide panniers without snagging pedals.',
    summary: 'Riders compared stair-channel widths and brush-bristle wheel brakes across seven suburban stations. Several commenters noted that steep older overpasses still need elevator redundancy for cargo bikes and wheelchairs.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'agri-sensors',
    subreddit: 'orchardtech',
    title: 'Open-source frost alarm saved our early apricot blossoms with two hours to spare',
    oneLine: 'A $22 solar sensor triggered overhead micro-sprinklers when wet-bulb temperature dipped below zero.',
    summary: 'A small-scale grower shared wiring diagrams and calibration offsets for three backyard weather stations built from off-the-shelf temperature probes. The local radio relay worked reliably even when rural cell service dropped out.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'marine-ecology',
    subreddit: 'coastalscience',
    title: 'Before-and-after drone mosaics of a breached sea-wall salt marsh restoration',
    oneLine: 'Within eighteen months of removing the failing dike, native cordgrass colonized nine hectares.',
    summary: 'Amateur aerial mappers stitched quarterly orthophotos showing tidal channels carving natural meanders across former pasture. Fishermen in the thread reported juvenile flounder returning to the upper creek.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'public-libraries',
    subreddit: 'civictools',
    title: 'Our neighborhood tool library’s most borrowed items of 2026 (surprise #1: thermal cameras)',
    oneLine: 'Infrared phone attachments beat pressure washers and miter saws by nearly two to one.',
    summary: 'Volunteers published anonymized checkout tallies from 4,200 annual loans. Homeowners borrowed handheld thermal cameras all autumn to locate uninsulated attic hatches and drafty window sashes before winter.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'gadget-hype',
    subreddit: 'gadgetwatch',
    title: 'Unboxing the limited-edition $1,900 titanium smart coffee scale with companion club',
    oneLine: 'The machined puck pairs over Bluetooth to unlock pour-over leaderboards for $12 a month.',
    summary: 'Initial impressions focused on the magnetic charging coaster and braided cable, while commenters questioned why a kitchen scale requires account registration before switching from grams to ounces.',
  },
  {
    section: 'Reddit', sourceKey: 'capture:reddit', domain: 'reddit-capture.example', topic: 'water-infra',
    subreddit: 'urbanhydro',
    title: 'Mapping every daylighted creek in the metro area from 1910 sewer blueprints',
    oneLine: 'Digitized municipal drainage plates reveal twelve buried tributaries feasible for park restoration.',
    summary: 'An urban hydrologist overlaid century-old linen drainage maps onto modern LiDAR elevation grids. Several neighborhoods with chronic basement flooding sit directly atop culverted stream valleys.',
  },
];

/**
 * Day 4 (the latest day, `--today`, default 2026-12-18) flagship stories, hostile cases,
 * cross-source groups, link-digest newsletter, social reactions, and opening summary.
 */
function buildLatestDayPlan(
  pairMeaningVecs: [number[], number[]],
  pairJudgedYesVecs: [number[], number[]],
  pairJudgedNoVecs: [number[], number[]],
): DemoDayPlan {
  const sharedLeadUrl = 'https://harbor-ledger.example/2026/12/electric-ferry-winter-grid';
  const stories: DemoStorySpec[] = [
    // --- LEAD 1: HN + Widely covered across 4 sources (exact canonical link match!) ---
    {
      slug: 'd4-hn-ferry-grid',
      section: 'Hacker News',
      sourceKey: 'hn:front',
      title: 'North Sound electric ferries cut winter fuel bills 61% while stabilizing coastal substations',
      url: sharedLeadUrl,
      topic: 'transit-rail',
      secondaryTopic: 'grid-storage',
      hour: 8,
      points: 486,
      commentsCount: 214,
      hnRank: 1,
      summary: 'A full-year operational audit of six all-electric commuter ferries on the North Sound crossing shows propulsion and shore-charging costs fell sixty-one percent below diesel equivalents even during December gales. By buffering fast nine-minute dock charges behind pier-side lithium-iron-phosphate banks, the terminals also absorb overnight wind surpluses and steady rural feeder voltages during evening peaks.',
      keyPoints: [
        'Operating energy costs dropped 61% across 14,200 crossings compared with twin diesel hulls.',
        'Pier-side buffer batteries cap peak utility draw at 1.4 MW despite 4.2 MW vessel charging.',
        'Automated ice-clearing dock plugs kept winter dispatch reliability at 99.3%.',
      ],
      oneLine: 'Six electric ferries cut winter fuel costs 61% using pier-side buffer batteries that steady coastal grids.',
      comments: [
        {
          id: '904001',
          author: 'maren_k',
          text: 'The pier buffer bank is the real hero here. Rural coastal feeders cannot swallow a four-megawatt spike every twenty minutes, so decoupling the quay plug from the substation saved a decade of line upgrades.',
        },
        {
          id: '904002',
          author: 'tomas_b',
          parentId: '904001',
          text: 'True, though the report glosses over dry-dock crane upgrades. Our yard spent nearly $1.2M reinforcing haul-out cradles for the heavier hull packs before the first vessel arrived.',
        },
        {
          id: '904003',
          author: 'nina_harbor',
          text: 'One correction on page 14 of the PDF: the 61% figure compares electricity against unsubsidized marine gasoil, not the tax-exempt commercial rate older ferries paid until 2024.',
        },
      ],
      discussion: {
        narrative: 'Commenters focused on the shore-side battery buffers as the key engineering choice that avoided expensive coastal substation upgrades. Marine engineers pushed back that upfront shipyard cradle reinforcement and shore-plug winterization are underweighted in the operating headline, while a reader noted the fuel baseline used unsubsidized marine gasoil.',
        themes: ['Ferry electrification', 'Pier battery buffers', 'Maritime maintenance costs and winter dry-dock schedules'],
        pushback: 'Shipyard engineers noted dry-dock reinforcement and shore-charger capital costs were omitted from the 61% fuel headline.',
        corrections: 'The 61% savings compare electricity against unsubsidized marine gasoil rather than the older tax-exempt commercial fuel rate.',
        quotes: [
          {
            author: 'maren_k',
            text: 'decoupling the quay plug from the substation saved a decade of line upgrades.',
            commentId: '904001',
          },
          {
            author: 'tomas_b',
            text: 'Our yard spent nearly $1.2M reinforcing haul-out cradles for the heavier hull packs before the first vessel arrived.',
            commentId: '904002',
          },
        ],
      },
    },
    // Same canonical URL on Harbor Ledger, Rail & Ferry Gazette, and Coast Digest -> 4 distinct sources!
    {
      slug: 'd4-cities-ferry-grid',
      section: 'Cities',
      sourceKey: 'feed:harbor-ledger',
      title: 'North Sound electric ferries finish first full winter under budget',
      url: sharedLeadUrl,
      topic: 'transit-rail',
      secondaryTopic: 'grid-storage',
      hour: 9,
      summary: 'Harbor Ledger reviews the municipal transit board’s winter audit of the North Sound electric fleet, highlighting quiet cabins, shorter boarding intervals, and lower pier maintenance costs.',
      keyPoints: ['99.3% on-time reliability through December storms.', 'Substation voltage sags dropped after pier banks went live.'],
      oneLine: 'The North Sound electric fleet finished its first winter under budget with 99.3% reliability.',
    },
    {
      slug: 'd4-rail-ferry-grid',
      section: 'Cities',
      sourceKey: 'feed:rail-ferry',
      title: 'How pier-side buffer batteries let electric ferries charge in nine minutes',
      url: sharedLeadUrl,
      topic: 'transit-rail',
      secondaryTopic: 'grid-storage',
      hour: 10,
      summary: 'Rail & Ferry Gazette breaks down the 4.2-megawatt pantograph connector and thermal management loops that let the North Sound fleet recharge between short commuter turnarounds.',
      keyPoints: ['9-minute automated shore plug cycle.', 'Buffered by modular LFP containers on the quay.'],
      oneLine: 'Pier-side LFP containers deliver 4.2 MW ferry charges during nine-minute commuter turnarounds.',
    },

    // --- LEAD 2: HN + Open source (compilers-os, boosted by accepted interest + archived copy!) ---
    {
      slug: 'd4-hn-wal-compaction',
      section: 'Hacker News',
      sourceKey: 'hn:front',
      title: 'Replacing our write-ahead log compactor cut tail read latency by 80% on single-node SQL stores',
      url: 'https://kernel-loom.example/2026/12/wal-compaction-tail-latency',
      topic: 'compilers-os',
      hour: 7,
      points: 412,
      commentsCount: 168,
      hnRank: 2,
      archived: true,
      summary: 'Maintainers of an open-source embedded SQL engine describe replacing stop-the-world checkpoint merges with paced, page-granular copy-on-write compaction. Under mixed read-write workloads on commodity NVMe drives, ninety-ninth-percentile reader stalls fell from 640 milliseconds to 118 milliseconds while keeping crash recovery strictly linear in active transaction count.',
      keyPoints: [
        'Paced copy-on-write checkpoints eliminate stop-the-world reader stalls.',
        'p99 query latency fell from 640 ms to 118 ms under heavy concurrent writes.',
        'Crash-recovery verification passed 10,000 simulated sudden power cuts.',
      ],
      oneLine: 'Paced page-granular WAL compaction cut p99 read stalls by 80% without sacrificing linear crash recovery.',
      comments: [
        {
          id: '904101',
          author: 'soren_db',
          text: 'Most local-first apps do not need distributed consensus; they need a single-file engine that never freezes the UI thread during a background checkpoint.',
        },
        {
          id: '904102',
          author: 'hana_fs',
          parentId: '904101',
          text: 'Agreed, though pacing compaction has a classic failure mode: if write bursts stay above the pacing ceiling for ten minutes, the WAL grows unbounded until disk fills.',
        },
        {
          id: '904103',
          author: 'dev_plumbing',
          text: 'They handle that in section 4 with backpressure on writers once unmerged frames pass 64 MB, trading write bursts for predictable reader latency.',
        },
      ],
      discussion: {
        narrative: 'Systems programmers welcomed the focus on predictable single-node latency for local-first applications. Several commenters warned that paced compaction can allow unbounded WAL growth during sustained write bursts, while others pointed to the paper’s 64-megabyte writer backpressure cap as a sound tradeoff.',
        themes: ['Local-first storage engines', 'WAL compaction', 'Tail latency'],
        pushback: 'Engineers cautioned that strict compaction pacing risks unbounded log growth unless writer backpressure kicks in early.',
        corrections: '',
        quotes: [
          {
            author: 'soren_db',
            text: 'they need a single-file engine that never freezes the UI thread during a background checkpoint.',
            commentId: '904101',
          },
          {
            author: 'hana_fs',
            text: 'if write bursts stay above the pacing ceiling for ten minutes, the WAL grows unbounded until disk fills.',
            commentId: '904102',
          },
        ],
      },
    },

    // --- LEAD 3: Science (meaning-grouped across 2 sources!) ---
    {
      slug: 'd4-sci-kelp-a',
      section: 'Science',
      sourceKey: 'feed:meridian-science',
      title: 'Cold-water kelp buoys record triple the winter carbon export predicted by satellite models',
      url: 'https://meridian-science.example/2026/12/kelp-buoys-winter-carbon',
      topic: 'marine-ecology',
      hour: 11,
      customVec: pairMeaningVecs[0],
      summary: 'Three years of moored sediment traps and acoustic drift buoys beneath northern kelp beds show that winter storm fronds transport far more organic carbon into deep shelf troughs than surface satellite estimates captured. Researchers credited low-cost acoustic tags attached to detached blades for revealing rapid down-canyon transport within forty-eight hours of gales.',
      keyPoints: [
        'Winter storm detachment moves 3x more kelp biomass below 200 m than summer models assumed.',
        'Acoustic blade tags tracked fronds into deep shelf canyons within 48 hours.',
        'Open telemetry datasets cover 14 coastal stations across three winters.',
      ],
      oneLine: 'Moored traps and acoustic tags show winter kelp beds export three times more deep-shelf carbon than estimated.',
    },
    {
      slug: 'd4-sci-kelp-b',
      section: 'Science',
      sourceKey: 'feed:tidewater-notes',
      title: 'Subsea traps reveal how storm-torn fronds carry coastal biomass into deep canyons',
      url: 'https://tidewater-notes.example/2026/12/subsea-kelp-canyon-export',
      topic: 'marine-ecology',
      hour: 12,
      customVec: pairMeaningVecs[1],
      summary: 'Tidewater Field Notes profiles the field crew behind the northern kelp buoy array, explaining how battery-powered sediment samplers survived six-metre swells to measure deep-water biomass transport.',
      keyPoints: ['Custom titanium trap collars resisted storm tangling.', 'Data confirms rapid canyon burial after winter gales.'],
      oneLine: 'Field teams recovered three winters of deep-water kelp sediment traps along northern shelf canyons.',
    },

    // --- LEAD 4: Policy (title-grouped across 2 sources!) ---
    {
      slug: 'd4-pol-repair-a',
      section: 'Policy',
      sourceKey: 'feed:civic-docket',
      title: 'Municipal right-to-repair ordinance mandates 14-year firmware support for transit kiosks by 2028',
      url: 'https://civic-docket.example/2026/12/right-to-repair-transit-kiosks-2028',
      topic: 'privacy-policy',
      secondaryTopic: 'hardware-repair',
      hour: 13,
      summary: 'A landmark municipal procurement standard adopted across six port cities requires every new fare kiosk, parking meter, and air-quality display purchased after 2028 to ship with fourteen years of security updates or an escrow release of signed bootloaders and schematics. City comptrollers said premature vendor end-of-life notices had cost taxpayers millions in needless hardware swaps.',
      keyPoints: [
        'Applies to municipal fare kiosks, environmental monitors, and signage procured from 2028.',
        'Vendors must provide 14-year firmware maintenance or release signed bootloaders into escrow.',
        'Repair workshops gain guaranteed access to diagnostic pinouts and spare display modules.',
      ],
      oneLine: 'Six port cities now mandate 14-year firmware support or bootloader escrow for public kiosks by 2028.',
    },
    {
      slug: 'd4-pol-repair-b',
      section: 'Policy',
      sourceKey: 'feed:northbridge-policy',
      title: 'Right-to-repair ordinance mandates 14-year firmware support for municipal transit kiosks by 2028',
      url: 'https://northbridge-policy.example/2026/12/kiosk-firmware-escrow-2028',
      topic: 'privacy-policy',
      secondaryTopic: 'hardware-repair',
      hour: 14,
      summary: 'Northbridge Policy Review examines the legal escrow clauses that let cities keep operating public infrastructure hardware even if a supplier folds or drops support.',
      keyPoints: ['Bootloader escrow triggers automatically on bankruptcy or missed patches.', 'Model language is freely reusable by smaller towns.'],
      oneLine: 'Legal analysis of the 2028 municipal kiosk bootloader-escrow and 14-year firmware rule.',
    },

    // --- LEAD 5: Reddit lead (with real comment tree & discussion summary!) ---
    {
      slug: 'd4-reddit-bike-kiosk',
      section: 'Reddit',
      sourceKey: 'capture:reddit',
      title: 'Our commuter rail line installed heated self-service bike repair kiosks at 12 stations — 6-month usage data',
      url: 'https://transit-craft.example/reports/heated-bike-kiosks-2026',
      permalink: 'https://reddit-capture.example/r/transitcraft/comments/demo401/',
      subreddit: 'transitcraft',
      topic: 'transit-rail',
      secondaryTopic: 'hardware-repair',
      hour: 15,
      points: 892,
      commentsCount: 143,
      summary: 'Six months of anonymized door-counter and pump-pressure telemetry from twelve suburban rail stations show commuters used the sheltered repair bays over 9,400 times, peaking during rainy morning rushes. Vandalism stayed near zero after maintenance crews mounted tools on retractable steel aircraft cables inside glass-fronted alcoves facing the ticket booth.',
      keyPoints: [
        '9,400 recorded uses across 12 commuter stations in six months.',
        'High-volume floor pumps and hex-key sets accounted for 78% of visits.',
        'Retractable steel tethers and glass visibility eliminated tool theft.',
      ],
      oneLine: 'Twelve commuter-rail bike repair kiosks logged 9,400 uses in six months with near-zero vandalism.',
      comments: [
        { id: 't1_rd401', author: 'a commenter', text: 'Putting the pump gauge inside a heated alcove is genius. Outdoor station pumps freeze solid every November and nobody trusts them after that.' },
        { id: 't1_rd402', author: 'a commenter', text: 'We tried open-air repair stands at our bus depot and lost every hex wrench in three weeks. Facing the glass toward the ticket window clearly made the difference.' },
        { id: 't1_rd403', author: 'a commenter', text: 'The QR sticker for reporting a frayed pump hose actually got fixed in 48 hours when I scanned it last month.' },
        { id: 't1_rd404', author: 'a commenter', text: 'Would love to see spare inner-tube vending machines beside the stand for commuters catching the 6:40 express.' },
        { id: 't1_rd405', author: 'a commenter', text: 'Also worth noting the wheel-truing slot fits 55 mm winter studded tires, unlike older narrow European stands.' },
      ],
      discussion: {
        narrative: 'Commuters praised placing the floor pumps inside heated alcoves so gauges do not freeze in winter, and credited sightlines to station ticket booths for deterring tool theft. Several riders suggested adding inner-tube dispensers and praised the wider stand jaws that accommodate winter studded tires.',
        themes: ['Commuter cycling infrastructure', 'Public maintenance', 'Winter transit design'],
        pushback: 'A few commenters noted unmonitored open-air stands elsewhere quickly lost tools without glass visibility and fast maintenance turnaround.',
        corrections: '',
        quotes: [
          { author: 'a commenter', text: 'Outdoor station pumps freeze solid every November and nobody trusts them after that.', commentId: 't1_rd401' },
          { author: 'a commenter', text: 'Facing the glass toward the ticket window clearly made the difference.', commentId: 't1_rd402' },
        ],
      },
    },

    // --- LEAD 6 / Judged close-call pair (Cities + Water infra, pre-seeded story_pair_answer = true) ---
    {
      slug: 'd4-cities-floodgate-a',
      section: 'Cities',
      sourceKey: 'feed:harbor-ledger',
      title: 'Automated tidal sluices trim North Estuary storm-surge crest by 34 centimetres',
      url: 'https://harbor-ledger.example/2026/12/north-estuary-sluice-crest',
      topic: 'water-infra',
      hour: 16,
      customVec: pairJudgedYesVecs[0],
      summary: 'Predictive pre-draining of three tidal canal basins twelve hours ahead of Tuesday’s spring-tide gale cut peak harbor water levels by thirty-four centimetres along the lower wharf. Engineers credited open barometric buoy feeds for giving operators six extra hours of lead time compared with older tide-table schedules.',
      keyPoints: [
        'Pre-draining three basins lowered peak surge by 34 cm along the lower wharf.',
        'Open barometric buoy telemetry added six hours of forecast lead time.',
      ],
      oneLine: 'Predictive pre-draining of North Estuary sluices cut Tuesday’s storm-surge crest by 34 centimetres.',
    },
    {
      slug: 'd4-policy-floodgate-b',
      section: 'Policy',
      sourceKey: 'feed:civic-docket',
      title: 'Harbor board credits six-hour buoy telemetry window for dry wharves during Tuesday’s spring gale',
      url: 'https://civic-docket.example/2026/12/harbor-board-buoy-telemetry-gale',
      topic: 'water-infra',
      hour: 17,
      customVec: pairJudgedYesVecs[1],
      summary: 'Minutes from the harbor commission’s post-storm briefing detail how shared coastal pressure sensors enabled early canal drawdowns without disrupting morning barge traffic.',
      keyPoints: ['Zero commercial wharf flooding reported.', 'Barge lock schedules resumed by noon.'],
      oneLine: 'Harbor commissioners credited early buoy telemetry for keeping wharves dry during Tuesday’s gale.',
    },

    // --- Judged close-call pair with answer = FALSE (different events on same topic) ---
    {
      slug: 'd4-hn-close-no-a',
      section: 'Hacker News',
      sourceKey: 'hn:front',
      title: 'Benchmarking cold-start times of static WebAssembly filter plugins',
      url: 'https://wasm-notes.example/2026/12/cold-start-filter-plugins',
      topic: 'compilers-os',
      hour: 11,
      points: 194,
      commentsCount: 62,
      hnRank: 5,
      customVec: pairJudgedNoVecs[0],
      summary: 'Pre-compiled module snapshots let a reverse proxy instantiate tenant-isolated request filters in 40 microseconds without an ambient JIT compiler.',
      keyPoints: ['40-microsecond instantiation from pre-compiled snapshots.', 'Zero JIT attack surface in worker processes.'],
      oneLine: 'Pre-compiled snapshots cut WebAssembly filter cold starts to 40 microseconds with no JIT.',
    },
    {
      slug: 'd4-os-close-no-b',
      section: 'Open source',
      sourceKey: 'feed:patchwork-dispatch',
      title: 'Sandboxed WebAssembly PDF thumbnailer drops memory ceiling to 24 megabytes',
      url: 'https://patchwork-dispatch.example/2026/12/wasm-pdf-thumbnailer',
      topic: 'compilers-os',
      hour: 12,
      customVec: pairJudgedNoVecs[1],
      summary: 'A document-archive project moved untrusted PDF rendering into a linear-memory sandbox so malformed fonts cannot crash the main indexing daemon.',
      keyPoints: ['Hard 24 MB memory cap per document.', 'Eliminates native C parser crashes in the host process.'],
      oneLine: 'Moving PDF thumbnailing into a 24 MB WebAssembly sandbox isolates malformed document crashes.',
    },

    // --- HOSTILE CASES (placed with high scores / recent hours so they visibly render in the latest edition!) ---
    // 1. HTML and script-looking text in title & summary (must render escaped!)
    {
      slug: 'd4-hostile-xss',
      section: 'Open source',
      sourceKey: 'feed:kernel-loom',
      title: 'Why <script>alert("xss")</script> & <img src=x onerror=alert(1)> still slip past naive HTML sanitizers',
      url: 'https://kernel-loom.example/2026/12/html-sanitizer-edge-cases',
      topic: 'compilers-os',
      secondaryTopic: 'privacy-policy',
      hour: 21,
      summary: 'Security auditors tested twelve regex-based feed scrubbers against nested markup like </article><script>window.__xss=1</script>, unquoted attributes, and javascript:alert(1) hrefs. Only parsers that emit an allowlisted DOM tree and validate URL schemes neutralized every <b>hostile</b> payload.',
      keyPoints: [
        'Regex scrubbers failed on </article><script> breakouts and mixed-case entities.',
        'Allowlisted DOM serialization plus strict http(s) href validation blocked all test vectors.',
      ],
      oneLine: 'Audit of twelve feed sanitizers shows why <script> and <img onerror> payloads bypass regex scrubbers.',
    },
    // 2. ~200-character title (198 chars!)
    {
      slug: 'd4-hostile-long-title',
      section: 'Policy',
      sourceKey: 'feed:civic-docket',
      title: 'Inter-Municipal Coastal Resilience, Ferry Electrification, Stormwater Wetland Financing, and Open Telemetry Procurement Commission Releases Its Comprehensive 2026–2036 Implementation Framework Report',
      url: 'https://civic-docket.example/2026/12/coastal-resilience-framework-2036',
      topic: 'privacy-policy',
      hour: 21,
      summary: 'The joint regional commission published a 180-page financing blueprint pooling municipal green bonds for ferry electrification, stormwater wetlands, and open sensor networks over the next decade.',
      keyPoints: ['Pools bond capacity across 19 coastal municipalities.', 'Requires open telemetry APIs for every funded project.'],
      oneLine: 'Nineteen coastal towns publish a pooled 10-year financing framework for ferries, wetlands, and open sensors.',
    },
    // 3. Right-to-left Arabic title
    {
      slug: 'd4-hostile-rtl-ar',
      section: 'Cities',
      sourceKey: 'feed:harbor-ledger',
      title: 'تقرير جديد حول تخزين الطاقة الشمسية في شبكات الأحياء الساحلية خلال فصل الشتاء',
      url: 'https://harbor-ledger.example/2026/12/arabic-coastal-microgrid-report',
      topic: 'grid-storage',
      hour: 21,
      summary: 'A bilingual municipal energy briefing details how neighborhood solar-plus-battery co-ops cut winter distribution losses along Mediterranean-style coastal districts.',
      keyPoints: ['Shared neighborhood inverters smooth winter evening peaks.'],
      oneLine: 'Bilingual coastal energy report on neighborhood winter battery storage and shared inverters.',
    },
    // 4. Right-to-left Hebrew title
    {
      slug: 'd4-hostile-rtl-he',
      section: 'Science',
      sourceKey: 'feed:tidewater-notes',
      title: 'מחקר חדש בוחן שיקום שוניות צפוניות באמצעות חיישנים פתוחים ומדידת זרמים',
      url: 'https://tidewater-notes.example/2026/12/hebrew-reef-telemetry-study',
      topic: 'marine-ecology',
      hour: 21,
      summary: 'Marine biologists published open-hardware current-meter blueprints used to track larval settlement on restored northern reef blocks.',
      keyPoints: ['Open current-meter designs cut monitoring costs by 70%.'],
      oneLine: 'Open-hardware current sensors track larval settlement across restored coastal reef blocks.',
    },
    // 5. Emoji title & summary
    {
      slug: 'd4-hostile-emoji',
      section: 'Cities',
      sourceKey: 'feed:rail-ferry',
      title: '🚲⚡ Municipal cargo-bike charging lockers expand to 14 stations — winter battery telemetry results',
      url: 'https://rail-ferry.example/2026/12/cargo-bike-charging-lockers',
      topic: 'transit-rail',
      hour: 20,
      summary: 'Fourteen heated street-level lockers now let couriers and parents safely recharge 🔋 lithium cargo-bike packs above freezing while transferring to regional rail. Thermal sensors pause charging automatically if a pack enters below 2°C.',
      keyPoints: ['Heated bays prevent cold-weather lithium plating.', 'Expanded to 14 rail and ferry interchanges.'],
      oneLine: 'Heated cargo-bike charging lockers expand to 14 stations with cold-battery protection.',
    },
    // 6. Very long unbroken URL
    {
      slug: 'd4-hostile-long-url',
      section: 'Science',
      sourceKey: 'feed:meridian-science',
      title: 'Open estuary salinity calibration archive publishes 2026 continuous buoy time series',
      url: 'https://archive-telemetry.example/datasets/2026/12/north-harbor-estuary-salinity-buoy-calibration-series-alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma-tau-upsilon-phi-chi-psi-omega-20261218.csv',
      topic: 'water-infra',
      hour: 20,
      summary: 'Oceanography technicians released raw hourly conductivity and temperature logs at https://archive-telemetry.example/datasets/2026/12/north-harbor-estuary-salinity-buoy-calibration-series-alpha-beta-gamma-delta-epsilon-zeta-eta-theta-iota-kappa-lambda-mu-nu-xi-omicron-pi-rho-sigma-tau-upsilon-phi-chi-psi-omega-20261218.csv with full drift-correction coefficients.',
      keyPoints: ['Continuous hourly logs from 22 estuarine buoys.', 'Includes full sensor-drift calibration tables.'],
      oneLine: 'Raw hourly salinity and drift-calibration logs published from 22 estuarine monitoring buoys.',
    },
    // 7. Very short 2-word title
    {
      slug: 'd4-short-title',
      section: 'Science',
      sourceKey: 'feed:meridian-science',
      title: 'Tide clocks',
      url: 'https://meridian-science.example/2026/12/tide-clocks',
      topic: 'astronomy-optics',
      hour: 19,
      summary: 'Why mechanical brass tide indicators drift by twenty minutes each spring and how harmonic cam gears model mixed semidiurnal harbors.',
      keyPoints: ['Explains harmonic lunar-solar gear trains.'],
      oneLine: 'How mechanical harmonic gears model mixed semidiurnal harbor tides.',
    },
    // 8. Story with NO summary (eligible for In brief, never leads!)
    {
      slug: 'd4-hn-no-summary',
      section: 'Hacker News',
      sourceKey: 'hn:front',
      title: 'Ask HN: What small self-hosted tools have you run quietly for more than five years?',
      url: 'https://selfhost-thread.example/2026/12/five-year-tools',
      topic: 'compilers-os',
      hour: 18,
      points: 318,
      commentsCount: 192,
      hnRank: 3,
      // No article summary -> tests "stories with no summary" in brief / lead ineligibility!
      comments: [
        { id: '904201', author: 'claire_ops', text: 'Plain Postgres, a static feed generator, and cron backups have survived three hardware migrations without a single breaking upgrade.' },
        { id: '904202', author: 'jon_mail', text: 'My local book catalog and an IMAP mirror running on a 2019 mini-PC; zero dependency churn in six years.' },
      ],
      discussion: {
        narrative: 'Readers overwhelmingly named boring, dependency-light software — static site builders, Postgres, and plain IMAP mirrors — as the tools that outlasted hardware upgrades.',
        themes: ['Self-hosting longevity', 'Low-maintenance software'],
        pushback: '',
        corrections: '',
        quotes: [
          { author: 'claire_ops', text: 'Plain Postgres, a static feed generator, and cron backups have survived three hardware migrations without a single breaking upgrade.', commentId: '904201' },
        ],
      },
    },
    // 9. Stories whose article_text failed (HTTP 403) and summary is missing -> "Not ready" on What was left out!
    {
      slug: 'd4-not-ready-1',
      section: 'Policy',
      sourceKey: 'feed:northbridge-policy',
      title: 'Port tariff committee draft minutes on shore-power billing exemptions',
      url: 'https://northbridge-policy.example/2026/12/shore-power-tariff-draft',
      topic: 'grid-storage',
      hour: 6,
      fetchFailed: true,
    },
    {
      slug: 'd4-not-ready-2',
      section: 'Science',
      sourceKey: 'feed:meridian-science',
      title: 'Paywalled monograph on deep-estuary acoustic backscatter calibration',
      url: 'https://meridian-science.example/2026/12/backscatter-monograph',
      topic: 'marine-ecology',
      hour: 5,
      fetchFailed: true,
    },
    {
      slug: 'd4-not-ready-3',
      section: 'Open source',
      sourceKey: 'feed:patchwork-dispatch',
      title: 'Mirror outage blocks release notes for embedded CAN-bus analyzer 4.2',
      url: 'https://patchwork-dispatch.example/2026/12/can-bus-4-2-notes',
      topic: 'hardware-repair',
      hour: 4,
      fetchFailed: true,
    },

    // --- Link-digest newsletter: Five Links from the Coast (M7 split format!) ---
    // Entry 0 shares canonical URL with Lead 1 -> contributes the 4th source to "Widely covered · 4 sources"!
    {
      slug: 'd4-digest-0',
      section: 'Newsletters',
      sourceKey: 'newsletters',
      senderName: 'Five Links from the Coast',
      senderHandle: 'links@coast-digest.example',
      digestIssueId: 'coast-digest-2026-12-18',
      digestIndex: 0,
      title: 'North Sound electric ferry winter audit shows 61% fuel savings',
      url: sharedLeadUrl,
      topic: 'transit-rail',
      secondaryTopic: 'grid-storage',
      hour: 13,
      summary: 'A landmark winter report shows shore-side battery buffers let six electric commuter ferries cut energy costs by more than half while stabilizing local coastal feeders.',
      oneLine: 'Shore-side battery buffers let six electric ferries cut winter fuel costs by 61%.',
    },
    {
      slug: 'd4-digest-1',
      section: 'Newsletters',
      sourceKey: 'newsletters',
      senderName: 'Five Links from the Coast',
      senderHandle: 'links@coast-digest.example',
      digestIssueId: 'coast-digest-2026-12-18',
      digestIndex: 1,
      title: 'Harbor archive digitizes 1930s wooden boatbuilding lofting templates',
      url: 'https://boatloft-archive.example/2026/12/lofting-templates',
      topic: 'public-libraries',
      hour: 13,
      summary: 'Volunteers scanned two hundred full-scale cedar hull plans from a retired shipyard loft and released printable SVG patterns under a public-domain dedication.',
      oneLine: 'Two hundred 1930s wooden hull lofting plans digitized as public-domain SVGs.',
    },
    {
      slug: 'd4-digest-2',
      section: 'Newsletters',
      sourceKey: 'newsletters',
      senderName: 'Five Links from the Coast',
      senderHandle: 'links@coast-digest.example',
      digestIssueId: 'coast-digest-2026-12-18',
      digestIndex: 2,
      title: 'Why brine-cooled heat pumps outperform air-source units in foggy salt air',
      url: 'https://coastal-thermal.example/2026/12/brine-heat-pumps',
      topic: 'grid-storage',
      hour: 13,
      summary: 'Salt spray corrodes outdoor aluminum condenser fins within five winters; closed ground-loop or seawater exchangers avoid defrost cycles altogether.',
      oneLine: 'Closed seawater heat exchangers avoid winter defrost stalls and coastal fin corrosion.',
    },
    {
      slug: 'd4-digest-3',
      section: 'Newsletters',
      sourceKey: 'newsletters',
      senderName: 'Five Links from the Coast',
      senderHandle: 'links@coast-digest.example',
      digestIssueId: 'coast-digest-2026-12-18',
      digestIndex: 3,
      title: 'Small-harbor tide gauges switch to open JSON feeds for kayakers and pilots',
      url: 'https://harbor-gauges.example/2026/12/open-json-tides',
      topic: 'water-infra',
      hour: 13,
      summary: 'Eighteen volunteer-run wharf gauges now publish five-minute barometric and tide-height readings with no API key required.',
      oneLine: 'Eighteen volunteer wharf gauges now publish keyless five-minute tide and pressure feeds.',
    },
    {
      slug: 'd4-digest-4',
      section: 'Newsletters',
      sourceKey: 'newsletters',
      senderName: 'Five Links from the Coast',
      senderHandle: 'links@coast-digest.example',
      digestIssueId: 'coast-digest-2026-12-18',
      digestIndex: 4,
      title: 'Winter ferry timetable tweaks add late-evening sailings on Thursdays',
      url: 'https://northsound-ferries.example/2026/12/thursday-evening-sailings',
      topic: 'transit-rail',
      hour: 13,
      summary: 'Following rider petitions from night-shift hospital staff and evening-class students, the 10:15 p.m. crossing returns every Thursday starting next week.',
      oneLine: 'A 10:15 p.m. Thursday ferry crossing returns next week after commuter petitions.',
    },
  ];

  // Fill out the rest of Day 4's candidate pool (~76 total stories) from the curated bank,
  // ensuring every section has plenty of candidates AND gadget-hype stories sit high enough
  // by base score that the reader's `less` interest genuinely lowers them into "Lowered by your feedback".
  stories.push(...expandBankForDay(4));

  // Social posts on Bluesky and Mastodon for Day 4 (matched to leads + topics + 1 muted topic + 1 private/non-quotable post)
  const socialPosts: DemoSocialPostSpec[] = [
    // Lead 1 reactions (Bluesky + Mastodon)
    {
      id: 'd4-bsky-1', network: 'bluesky', feedKey: 'bsky:following', handle: 'tomas-k.demo.example', name: 'Tomas K.',
      url: 'https://pds.demo.example/profile/tomas-k.demo.example/post/3ld4a01',
      text: 'The North Sound ferry audit is the best transit engineering readout this year. Pier-side LFP buffer banks completely sidestepped a decade of coastal feeder upgrades.',
      quotable: true, engagement: 64, topic: 'transit-rail', storySlug: 'd4-hn-ferry-grid', matchMethod: 'link',
    },
    {
      id: 'd4-bsky-2', network: 'bluesky', feedKey: 'bsky:civic', handle: 'linnea-holm.demo.example', name: 'Linnea Holm',
      url: 'https://pds.demo.example/profile/linnea-holm.demo.example/post/3ld4a02',
      text: '99.3% reliability through December gales on electric catamarans puts the cold-weather range myth to rest.',
      quotable: true, engagement: 48, topic: 'transit-rail', storySlug: 'd4-hn-ferry-grid', matchMethod: 'link',
    },
    {
      id: 'd4-bsky-3', network: 'bluesky', feedKey: 'bsky:following', handle: 'priya-r.demo.example', name: 'Priya R.',
      url: 'https://pds.demo.example/profile/priya-r.demo.example/post/3ld4a03',
      text: 'Worth reading the appendix on shore-side winter plug heating — tiny power budget compared with diesel idling.',
      quotable: true, engagement: 29, topic: 'grid-storage', storySlug: 'd4-hn-ferry-grid', matchMethod: 'meaning',
    },
    {
      id: 'd4-masto-1', network: 'mastodon', feedKey: 'masto:home', handle: 'nadia@mastodon.demo.example', name: 'Nadia S.',
      url: 'https://mastodon.demo.example/@nadia/113840101',
      text: 'Impressive numbers on the North Sound electric ferries, though our local shipyard engineers are right to point out dry-dock cradle refits should sit on the capital ledger too.',
      quotable: true, engagement: 41, topic: 'transit-rail', storySlug: 'd4-hn-ferry-grid', matchMethod: 'link',
    },
    {
      id: 'd4-masto-2', network: 'mastodon', feedKey: 'masto:urbanism', handle: 'devon@mastodon.demo.example', name: 'Devon P.',
      url: 'https://mastodon.demo.example/@devon/113840102',
      text: 'Still, cutting operating fuel spend by 61% while stabilizing rural coastal substations is a huge win for small port authorities.',
      quotable: true, engagement: 27, topic: 'grid-storage', storySlug: 'd4-hn-ferry-grid', matchMethod: 'meaning',
    },
    // Non-public followers-only post on Mastodon (counts in stats, never quoted or shown in trace text!)
    {
      id: 'd4-masto-priv', network: 'mastodon', feedKey: 'masto:home', handle: 'claire-b@mastodon.demo.example', name: 'Claire B.',
      url: 'https://mastodon.demo.example/@claire-b/113840103',
      text: 'Internal ferry crew notes from our pier shift (followers-only test text, never quoted).',
      quotable: false, sensitive: true, engagement: 12, topic: 'transit-rail', storySlug: 'd4-hn-ferry-grid', matchMethod: 'meaning',
    },

    // Lead 2 reactions (WAL compaction, Bluesky + Mastodon)
    {
      id: 'd4-bsky-4', network: 'bluesky', feedKey: 'bsky:following', handle: 'kenji-w.demo.example', name: 'Kenji W.',
      url: 'https://pds.demo.example/profile/kenji-w.demo.example/post/3ld4a04',
      text: 'Paced copy-on-write WAL compaction dropping p99 stalls from 640 ms to 118 ms is exactly what local-first desktop apps need.',
      quotable: true, engagement: 53, topic: 'compilers-os', storySlug: 'd4-hn-wal-compaction', matchMethod: 'link',
    },
    {
      id: 'd4-bsky-5', network: 'bluesky', feedKey: 'bsky:following', handle: 'samir-m.demo.example', name: 'Samir M.',
      url: 'https://pds.demo.example/profile/samir-m.demo.example/post/3ld4a05',
      text: 'Appreciate that they tested 10,000 real sudden power cuts instead of trusting fsync flags on paper.',
      quotable: true, engagement: 37, topic: 'compilers-os', storySlug: 'd4-hn-wal-compaction', matchMethod: 'meaning',
    },
    {
      id: 'd4-masto-3', network: 'mastodon', feedKey: 'masto:home', handle: 'owen@mastodon.demo.example', name: 'Owen L.',
      url: 'https://mastodon.demo.example/@owen/113840104',
      text: 'Capping unmerged WAL frames at 64 MB with writer backpressure is honest engineering — bounded latency beats pretending disk bandwidth is infinite.',
      quotable: true, engagement: 31, topic: 'compilers-os', storySlug: 'd4-hn-wal-compaction', matchMethod: 'link',
    },
    {
      id: 'd4-masto-4', network: 'mastodon', feedKey: 'masto:home', handle: 'marta@mastodon.demo.example', name: 'Marta V.',
      url: 'https://mastodon.demo.example/@marta/113840105',
      text: 'Bookmarking this WAL compaction write-up for our archival indexer.',
      quotable: true, engagement: 18, topic: 'compilers-os', storySlug: 'd4-hn-wal-compaction', matchMethod: 'link',
    },

    // Lead 4 reactions (Right-to-repair kiosks, Mastodon)
    {
      id: 'd4-masto-5', network: 'mastodon', feedKey: 'masto:urbanism', handle: 'nadia@mastodon.demo.example', name: 'Nadia S.',
      url: 'https://mastodon.demo.example/@nadia/113840106',
      text: 'Bootloader escrow after 14 years should be standard in every municipal hardware contract. Too many working fare machines went to landfills over expired certificates.',
      quotable: true, engagement: 45, topic: 'privacy-policy', storySlug: 'd4-pol-repair-a', matchMethod: 'link',
    },
    {
      id: 'd4-masto-6', network: 'mastodon', feedKey: 'masto:home', handle: 'devon@mastodon.demo.example', name: 'Devon P.',
      url: 'https://mastodon.demo.example/@devon/113840107',
      text: 'Six port cities adopting identical escrow wording gives smaller towns copy-paste procurement leverage.',
      quotable: true, engagement: 24, topic: 'privacy-policy', storySlug: 'd4-pol-repair-a', matchMethod: 'meaning',
    },

    // Topic 1: Winter ferry timetable changes (Bluesky + Mastodon)
    {
      id: 'd4-t1-1', network: 'bluesky', feedKey: 'bsky:civic', handle: 'tomas-k.demo.example', name: 'Tomas K.',
      url: 'https://pds.demo.example/profile/tomas-k.demo.example/post/3ld4t11',
      text: 'Thrilled to see the 10:15 p.m. Thursday ferry back on the winter timetable — makes evening concerts on the mainland doable again without driving.',
      quotable: true, engagement: 34, topic: 'transit-rail', clusterKey: 'topic-ferry-timetable',
    },
    {
      id: 'd4-t1-2', network: 'mastodon', feedKey: 'masto:urbanism', handle: 'nadia@mastodon.demo.example', name: 'Nadia S.',
      url: 'https://mastodon.demo.example/@nadia/113840201',
      text: 'Hospital night-shift nurses organized 900 signatures for that late Thursday sailing. Proof that publishing clear ridership counts works.',
      quotable: true, engagement: 29, topic: 'transit-rail', clusterKey: 'topic-ferry-timetable',
    },
    {
      id: 'd4-t1-3', network: 'bluesky', feedKey: 'bsky:following', handle: 'linnea-holm.demo.example', name: 'Linnea Holm',
      url: 'https://pds.demo.example/profile/linnea-holm.demo.example/post/3ld4t12',
      text: 'Hope the connecting feeder bus shifts ten minutes later so walk-on ferry riders do not sprint across the plaza.',
      quotable: true, engagement: 19, topic: 'transit-rail', clusterKey: 'topic-ferry-timetable',
    },
    {
      id: 'd4-t1-4', network: 'mastodon', feedKey: 'masto:home', handle: 'devon@mastodon.demo.example', name: 'Devon P.',
      url: 'https://mastodon.demo.example/@devon/113840202',
      text: 'Checked the GTFS feed: the feeder bus wait was extended by twelve minutes on Thursdays too.',
      quotable: true, engagement: 22, topic: 'transit-rail', clusterKey: 'topic-ferry-timetable',
    },

    // Topic 2: Community tool-library winter workshops (Mastodon + Bluesky)
    {
      id: 'd4-t2-1', network: 'mastodon', feedKey: 'masto:home', handle: 'marta@mastodon.demo.example', name: 'Marta V.',
      url: 'https://mastodon.demo.example/@marta/113840301',
      text: 'Borrowed a thermal camera from the branch tool library tonight and found three unsealed attic penetrations in ten minutes.',
      quotable: true, engagement: 52, topic: 'public-libraries', clusterKey: 'topic-tool-library',
    },
    {
      id: 'd4-t2-2', network: 'bluesky', feedKey: 'bsky:following', handle: 'priya-r.demo.example', name: 'Priya R.',
      url: 'https://pds.demo.example/profile/priya-r.demo.example/post/3ld4t21',
      text: 'Our neighborhood repair night fixed four kettles, two wool coats, and a 1980s sewing machine before closing time.',
      quotable: true, engagement: 38, topic: 'public-libraries', clusterKey: 'topic-tool-library',
    },
    {
      id: 'd4-t2-3', network: 'mastodon', feedKey: 'masto:urbanism', handle: 'owen@mastodon.demo.example', name: 'Owen L.',
      url: 'https://mastodon.demo.example/@owen/113840302',
      text: 'Thermal cameras are the single highest-return item a public tool library can stock in December.',
      quotable: true, engagement: 27, topic: 'public-libraries', clusterKey: 'topic-tool-library',
    },

    // Topic 3: Open orchard frost-monitoring kits (Bluesky)
    {
      id: 'd4-t3-1', network: 'bluesky', feedKey: 'bsky:following', handle: 'samir-m.demo.example', name: 'Samir M.',
      url: 'https://pds.demo.example/profile/samir-m.demo.example/post/3ld4t31',
      text: 'Three valleys are sharing LoRa frost-node calibration curves so small orchards do not buy proprietary weather subscriptions.',
      quotable: true, engagement: 31, topic: 'agri-sensors', clusterKey: 'topic-orchard-frost',
    },
    {
      id: 'd4-t3-2', network: 'bluesky', feedKey: 'bsky:civic', handle: 'kenji-w.demo.example', name: 'Kenji W.',
      url: 'https://pds.demo.example/profile/kenji-w.demo.example/post/3ld4t32',
      text: 'Five winters on one lithium primary cell is what happens when you wake the radio only on delta thresholds.',
      quotable: true, engagement: 25, topic: 'agri-sensors', clusterKey: 'topic-orchard-frost',
    },
    {
      id: 'd4-t3-3', network: 'bluesky', feedKey: 'bsky:following', handle: 'linnea-holm.demo.example', name: 'Linnea Holm',
      url: 'https://pds.demo.example/profile/linnea-holm.demo.example/post/3ld4t33',
      text: 'Potting the capacitive probe in marine epoxy solved every freeze-thaw failure from the 2024 batch.',
      quotable: true, engagement: 18, topic: 'agri-sensors', clusterKey: 'topic-orchard-frost',
    },

    // Topic 4 (MUTED by reader's mute_topic & text_mute!): Speculative token governance drama
    {
      id: 'd4-t4-1', network: 'bluesky', feedKey: 'bsky:following', handle: 'tomas-k.demo.example', name: 'Tomas K.',
      url: 'https://pds.demo.example/profile/tomas-k.demo.example/post/3ld4t41',
      text: 'Another speculative token governance vote got hijacked overnight by a flash-loaned treasury quorum.',
      quotable: true, engagement: 15, topic: 'crypto-hype', clusterKey: 'topic-token-drama',
    },
    {
      id: 'd4-t4-2', network: 'bluesky', feedKey: 'bsky:following', handle: 'samir-m.demo.example', name: 'Samir M.',
      url: 'https://pds.demo.example/profile/samir-m.demo.example/post/3ld4t42',
      text: 'Twelve-minute token voting windows with zero timelock keep repeating the same governance exploit.',
      quotable: true, engagement: 14, topic: 'crypto-hype', clusterKey: 'topic-token-drama',
    },
    {
      id: 'd4-t4-3', network: 'bluesky', feedKey: 'bsky:following', handle: 'kenji-w.demo.example', name: 'Kenji W.',
      url: 'https://pds.demo.example/profile/kenji-w.demo.example/post/3ld4t43',
      text: 'Cryptocurrency token launches and synthetic coin votes are still inventing financial bugs solved in 1920.',
      quotable: true, engagement: 16, topic: 'crypto-hype', clusterKey: 'topic-token-drama',
    },
  ];

  const reactions: DemoReactionSpec[] = [
    {
      storySlug: 'd4-hn-ferry-grid',
      reactions: [
        {
          network: 'bluesky',
          gist: 'People you follow on Bluesky praised the pier-side battery buffers and December reliability.',
          stance: 'supportive',
          quotePostIds: ['d4-bsky-1', 'd4-bsky-2'],
        },
        {
          network: 'mastodon',
          gist: 'People you follow on Mastodon welcomed the 61% fuel reduction while noting shipyard refit costs belong on the ledger.',
          stance: 'mixed',
          quotePostIds: ['d4-masto-1'],
        },
      ],
    },
    {
      storySlug: 'd4-hn-wal-compaction',
      reactions: [
        {
          network: 'bluesky',
          gist: 'People you follow on Bluesky welcomed the 80% drop in tail read stalls and real power-cut testing.',
          stance: 'supportive',
          quotePostIds: ['d4-bsky-4', 'd4-bsky-5'],
        },
        {
          network: 'mastodon',
          gist: 'People you follow on Mastodon highlighted the 64 MB backpressure cap as practical local-first engineering.',
          stance: 'supportive',
          quotePostIds: ['d4-masto-3'],
        },
      ],
    },
    {
      storySlug: 'd4-pol-repair-a',
      reactions: [
        {
          network: 'mastodon',
          gist: 'People you follow on Mastodon backed mandatory bootloader escrow to stop premature kiosk retirements.',
          stance: 'supportive',
          quotePostIds: ['d4-masto-5'],
        },
      ],
    },
  ];

  const socialTopics: DemoSocialTopicSpec[] = [
    {
      key: 'topic-ferry-timetable',
      title: 'Winter ferry timetable changes',
      summary: 'Commuters and transit riders celebrated the return of the late Thursday ferry crossing and coordinated feeder-bus connections.',
      topic: 'transit-rail',
      linkPostIds: ['d4-t1-1', 'd4-t1-2', 'd4-t1-4'],
    },
    {
      key: 'topic-tool-library',
      title: 'Community tool-library winter workshops',
      summary: 'Neighbors compared borrowing branch thermal cameras for winter draft checks and hosting volunteer repair nights.',
      topic: 'public-libraries',
      linkPostIds: ['d4-t2-1', 'd4-t2-2'],
    },
    {
      key: 'topic-orchard-frost',
      title: 'Open orchard frost-monitoring kits',
      summary: 'Growers and hardware builders swapped notes on low-power LoRa frost probes and marine-epoxy sensor potting.',
      topic: 'agri-sensors',
      linkPostIds: ['d4-t3-1', 'd4-t3-2'],
    },
    {
      key: 'topic-token-drama',
      title: 'Speculative token governance drama',
      summary: 'Posts criticized flash-loaned treasury votes and short governance windows in synthetic coin protocols.',
      topic: 'crypto-hype',
      linkPostIds: ['d4-t4-1', 'd4-t4-2'],
    },
  ];

  // Carefully grounded in the leads & topics above so recheckSummary() passes every sentence with fallback=false!
  const openingSummary =
    'North Sound electric ferries lead today after cutting winter fuel bills 61%, with people you follow on Bluesky praising the pier-side battery buffers and people you follow on Mastodon noting shipyard refit costs. ' +
    'On the software side, paced WAL compaction cut tail read latency by 80%, earning support on Bluesky and Mastodon for real power-cut testing. ' +
    'Among people you follow, conversation centred on winter ferry timetable changes, community tool-library winter workshops, and open orchard frost-monitoring kits.';

  return {
    dayOffset: 0,
    stories,
    socialPosts,
    reactions,
    socialTopics,
    openingSummary,
    judgedPairs: [
      { slugA: 'd4-cities-floodgate-a', slugB: 'd4-policy-floodgate-b', answer: true },
      { slugA: 'd4-hn-close-no-a', slugB: 'd4-os-close-no-b', answer: false },
    ],
  };
}

/**
 * Generates realistic daily candidate stories (55+ entries across all 7 sections) from the
 * curated bank for day index 0..4, varying headlines, editions, and metrics so every day
 * feels distinct and never repeats identical URLs across days.
 */
function expandBankForDay(dayIndex: number): DemoStorySpec[] {
  const dayLabels = [
    ['Northern Basin', 'first-quarter', 'pilot'],
    ['East Sound', 'winter', 'regional'],
    ['West Estuary', 'autumn-winter', 'municipal'],
    ['South Reach', 'December', 'coastal'],
    ['Outer Harbor', 'year-end', 'district'],
  ] as const;
  const [region, season, scale] = dayLabels[dayIndex]!;
  const out: DemoStorySpec[] = [];

  for (let i = 0; i < BACKGROUND_BANK.length; i++) {
    const entry = BACKGROUND_BANK[i]!;
    // Skip a few entries on day 4 to avoid overlapping slugs with flagship stories, keeping ~74 total/day.
    const slug = `d${dayIndex}-bg-${i}`;
    const isHn = entry.section === 'Hacker News';
    const isReddit = entry.section === 'Reddit';
    const isGadget = entry.topic === 'gadget-hype';
    const dayPrefix = dayIndex === 4 ? '' : `${region}: `;
    const title = dayIndex === 4 ? entry.title : `${dayPrefix}${entry.title[0]!.toLowerCase()}${entry.title.slice(1)}`;
    // Ensure gadget-hype stories have solid base scores (high HN points or late-day timestamp)
    // so the reader's `less` interest visibly pushes them below the section cut -> "Lowered by your feedback"!
    const hnPoints = isHn
      ? isGadget
        ? 295 - (i % 3) * 15
        : Math.max(38, 260 - ((i * 23 + dayIndex * 17) % 210))
      : undefined;
    const redditPoints = isReddit
      ? isGadget
        ? 540
        : Math.max(60, 480 - ((i * 37 + dayIndex * 29) % 390))
      : undefined;
    const hour = isGadget ? 19 : 5 + ((i * 3 + dayIndex * 2) % 14);

    out.push({
      slug,
      section: entry.section,
      sourceKey: entry.sourceKey,
      title,
      url: `https://${entry.domain}/2026/12/d${dayIndex}/${i}-${scale}-${season}`,
      topic: entry.topic,
      secondaryTopic: entry.secondaryTopic,
      hour,
      points: hnPoints ?? redditPoints,
      commentsCount: isHn ? Math.round((hnPoints ?? 50) * 0.42) : isReddit ? Math.round((redditPoints ?? 80) * 0.18) : undefined,
      hnRank: isHn ? 4 + i : undefined,
      senderName: entry.senderName,
      senderHandle: entry.senderHandle,
      subreddit: entry.subreddit,
      permalink: isReddit ? `https://reddit-capture.example/r/${entry.subreddit}/comments/d${dayIndex}p${i}/` : undefined,
      summary: entry.summary,
      keyPoints: [entry.oneLine],
      oneLine: entry.oneLine,
    });
  }
  return out;
}

/**
 * Days 0..3 (the four earlier consecutive days before `--today`).
 * Each day has its own 3 flagship stories (including HN discussions with verbatim quotes),
 * full 55-story background pool across all sections, social reactions, topics, and opening summary.
 */
function buildEarlierDayPlan(dayIndex: number): DemoDayPlan {
  const flagships: Record<number, {
    leadA: DemoStorySpec;
    leadB: DemoStorySpec;
    leadC: DemoStorySpec;
    topicTitle: string;
    topicSummary: string;
    topicAxis: DemoTopic;
    summary: string;
  }> = {
    0: {
      leadA: {
        slug: 'd0-hn-heat-network',
        section: 'Hacker News', sourceKey: 'hn:front',
        title: 'Open-protocol district heating controllers cut apartment radiator waste by 28%',
        url: 'https://kilowatt-lab.example/2026/12/open-district-heating',
        topic: 'grid-storage', hour: 9, points: 394, commentsCount: 152, hnRank: 1,
        summary: 'A cooperative of four hundred municipal apartments replaced proprietary radiator valves with open-firmware hydraulic controllers that balance return-water temperatures across risers. Fuel consumption fell twenty-eight percent over the first cold snap while top-floor rooms stopped overheating.',
        keyPoints: ['Return-water balancing cut heating fuel use 28%.', 'Open firmware eliminates vendor cloud dependency.'],
        oneLine: 'Open-firmware riser valves cut municipal apartment heating waste by 28% during December cold snaps.',
        comments: [
          { id: '900001', author: 'lukas_h', text: 'Balancing return temperatures across old cast-iron risers saves more gas than any smart thermostat on the wall.' },
          { id: '900002', author: 'vera_m', text: 'Crucial detail: the controllers keep working locally if the building router loses power.' },
        ],
        discussion: {
          narrative: 'Building engineers emphasized hydraulic riser balancing over room-level smart thermostats and welcomed local-only operation during router outages.',
          themes: ['District heating', 'Open building controls'],
          pushback: 'Several readers noted retrofitting brass manifold valves still requires a skilled plumber.',
          corrections: '',
          quotes: [{ author: 'lukas_h', text: 'Balancing return temperatures across old cast-iron risers saves more gas than any smart thermostat on the wall.', commentId: '900001' }],
        },
      },
      leadB: {
        slug: 'd0-sci-estuary-buoys',
        section: 'Science', sourceKey: 'feed:meridian-science',
        title: 'Low-cost optical turbidity buoys forecast shellfish-bed closures 18 hours earlier',
        url: 'https://meridian-science.example/2026/12/optical-turbidity-buoys',
        topic: 'marine-ecology', hour: 11,
        summary: 'Coastal growers deployed twelve solar-powered nephelometers built from open electronics to track river-plume silt after rainstorms, giving harvesters an eighteen-hour planning window.',
        keyPoints: ['18-hour earlier plume warnings.', 'Built for $340 per moored station.'],
        oneLine: 'Open-hardware turbidity buoys give shellfish growers 18 hours of extra storm-plume warning.',
      },
      leadC: {
        slug: 'd0-cities-tram-signal',
        section: 'Cities', sourceKey: 'feed:harbor-ledger',
        title: 'Redesigning twelve tram stops with raised curb islands eliminates car-dooring conflicts',
        url: 'https://harbor-ledger.example/2026/12/raised-tram-islands',
        topic: 'transit-rail', hour: 14,
        summary: 'One year after installing floating concrete boarding islands with rear bike channels along the harbour tramway, injury collisions dropped to zero and boarding times fell by a fifth.',
        keyPoints: ['Zero car-dooring injuries recorded in 12 months.', 'Boarding speeds rose 20%.'],
        oneLine: 'Floating tram boarding islands cut boarding times 20% and eliminated curb-lane collisions.',
      },
      topicTitle: 'Open-firmware home heating controls',
      topicSummary: 'Engineers and tenants compared local-only radiator valves and hydraulic balancing tricks for older apartment buildings.',
      topicAxis: 'grid-storage',
      summary: 'Open-protocol district heating controllers lead the edition after cutting apartment waste by 28%, alongside new turbidity buoys and raised tram islands. People you follow on Bluesky and Mastodon shared notes on open-firmware home heating controls.',
    },
    1: {
      leadA: {
        slug: 'd1-hn-git-packs',
        section: 'Hacker News', sourceKey: 'hn:front',
        title: 'How we shrank a 12-year monorepo clone from 9 GB to 420 MB with geometric repacking',
        url: 'https://kernel-loom.example/2026/12/geometric-repacking-monorepo',
        topic: 'compilers-os', hour: 8, points: 458, commentsCount: 189, hnRank: 1,
        summary: 'Release engineers audited twelve years of accidental binary fixtures and unindexed packfiles, combining geometric repacking with strict pre-receive object-size limits to bring fresh developer clones under forty seconds.',
        keyPoints: ['Clone payload dropped from 9 GB to 420 MB.', 'Geometric repacking keeps incremental fetches fast.'],
        oneLine: 'Geometric repacking and packfile cleanup cut a 12-year monorepo clone from 9 GB to 420 MB.',
        comments: [
          { id: '901001', author: 'paul_scm', text: 'Half of every bloated repository turns out to be three forgotten test videos committed in 2017.' },
          { id: '901002', author: 'mei_build', text: 'Geometric repacking on the server side solved our CI cache churn overnight without rewriting history.' },
        ],
        discussion: {
          narrative: 'Maintainers traded war stories about accidental large binary commits and praised server-side geometric repacking for accelerating CI clones without forcing history rewrites.',
          themes: ['Version control scaling', 'Developer tooling'],
          pushback: '',
          corrections: '',
          quotes: [{ author: 'mei_build', text: 'Geometric repacking on the server side solved our CI cache churn overnight without rewriting history.', commentId: '901002' }],
        },
      },
      leadB: {
        slug: 'd1-pol-open-transit',
        section: 'Policy', sourceKey: 'feed:civic-docket',
        title: 'Regional rail compact mandates open real-time departure feeds across all 14 operators',
        url: 'https://civic-docket.example/2026/12/open-realtime-rail-feeds',
        topic: 'transit-rail', secondaryTopic: 'privacy-policy', hour: 12,
        summary: 'Fourteen regional rail and ferry operators signed a data-sharing rule requiring keyless GTFS-RT feeds and live platform-change notices so independent passenger apps work without scraping.',
        keyPoints: ['Keyless GTFS-RT feeds across 14 operators.', 'Live elevator outage status included in the feed.'],
        oneLine: 'Fourteen regional transit operators commit to keyless real-time departure and elevator-status feeds.',
      },
      leadC: {
        slug: 'd1-os-oscilloscope',
        section: 'Open source', sourceKey: 'feed:patchwork-dispatch',
        title: 'Open-source protocol decoder adds 24 industrial fieldbus analyzers',
        url: 'https://patchwork-dispatch.example/2026/12/fieldbus-protocol-decoders',
        topic: 'hardware-repair', hour: 15,
        summary: 'A volunteer logic-analyzer project shipped clean Python decoders for two dozen legacy pump, HVAC, and elevator serial buses, helping repair technicians diagnose faults without vendor dongles.',
        keyPoints: ['24 legacy industrial serial protocols added.', 'Runs offline on any USB logic probe.'],
        oneLine: 'New open logic-analyzer decoders inspect 24 legacy HVAC and pump fieldbuses without vendor dongles.',
      },
      topicTitle: 'Self-hosted git mirrors and CI caches',
      topicSummary: 'Developers swapped recipes for geometric repacking, shallow clones, and lean self-hosted build runners.',
      topicAxis: 'compilers-os',
      summary: 'Geometric repacking leads today after cutting a 12-year monorepo clone from 9 GB to 420 MB, joined by new open real-time rail feeds and fieldbus protocol decoders. People you follow on Bluesky discussed self-hosted git mirrors and CI caches.',
    },
    2: {
      leadA: {
        slug: 'd2-hn-canal-locks',
        section: 'Hacker News', sourceKey: 'hn:front',
        title: 'Restoring mechanical water-saving side ponds on a 19th-century barge canal',
        url: 'https://estuary-hydro.example/2026/12/canal-side-ponds',
        topic: 'water-infra', hour: 9, points: 362, commentsCount: 134, hnRank: 1,
        summary: 'Civil engineers refurbished gravity-fed side reservoirs alongside six historic lock chambers, cutting summit-pound water loss per barge transit by fifty-five percent during dry summers using zero electric pumps.',
        keyPoints: ['Gravity side ponds save 55% of lockage water.', 'Uses zero electric pumping during dry spells.'],
        oneLine: 'Refurbished gravity side ponds cut historic canal lock water usage by 55% with zero electric pumps.',
        comments: [
          { id: '902001', author: 'graham_ce', text: 'Stepped gravity side ponds are pure nineteenth-century brilliance — zero moving motors and they still beat pumped back-feeding on lifecycle cost.' },
        ],
        discussion: {
          narrative: 'Civil engineers admired the elegance of stepped gravity reservoirs and compared maintenance costs against modern electric back-pumping stations.',
          themes: ['Waterway engineering', 'Passive infrastructure'],
          pushback: '',
          corrections: '',
          quotes: [{ author: 'graham_ce', text: 'zero moving motors and they still beat pumped back-feeding on lifecycle cost.', commentId: '902001' }],
        },
      },
      leadB: {
        slug: 'd2-sci-radio-array',
        section: 'Science', sourceKey: 'feed:meridian-science',
        title: 'Quiet-zone dipole array maps solar coronal mass ejections two days ahead of aurora alerts',
        url: 'https://meridian-science.example/2026/12/dipole-array-solar-alerts',
        topic: 'astronomy-optics', hour: 13,
        summary: 'A low-frequency dipole field built from wire fencing and commodity SDR receivers gives grid operators forty-eight hours of geomagnetically induced current warnings.',
        keyPoints: ['48-hour space-weather warning for transformer operators.', 'Built from commodity SDR hardware.'],
        oneLine: 'A low-frequency dipole array gives power-grid operators 48 hours of solar-storm warning.',
      },
      leadC: {
        slug: 'd2-cities-library-seed',
        section: 'Cities', sourceKey: 'feed:harbor-ledger',
        title: 'How a municipal seed and soil-tester library helped 600 urban plots cut fertilizer runoff',
        url: 'https://harbor-ledger.example/2026/12/municipal-seed-soil-library',
        topic: 'public-libraries', secondaryTopic: 'agri-sensors', hour: 16,
        summary: 'Community gardeners testing allotment soil with borrowed pH and nitrate kits discovered most beds were over-fertilized, cutting bay-bound phosphorus runoff sharply.',
        keyPoints: ['600 urban garden plots tested in 2026.', 'Cut unnecessary nitrogen applications by half.'],
        oneLine: 'Borrowed library soil-test kits helped 600 urban plots halve excess fertilizer applications.',
      },
      topicTitle: 'Passive water infrastructure and canal engineering',
      topicSummary: 'Readers shared photos and diagrams of gravity-fed lock side ponds, weir gauges, and stormwater parks.',
      topicAxis: 'water-infra',
      summary: 'Refurbished canal side ponds lead today after cutting lock water use by 55%, alongside solar-storm dipole arrays and municipal soil-testing libraries. People you follow on Mastodon shared notes on passive water infrastructure and canal engineering.',
    },
    3: {
      leadA: {
        slug: 'd3-hn-open-bios',
        section: 'Hacker News', sourceKey: 'hn:front',
        title: 'Shipping open-source system firmware on 4,000 refurbished municipal clinic workstations',
        url: 'https://solder-bench.example/2026/12/open-firmware-clinic-fleet',
        topic: 'hardware-repair', secondaryTopic: 'compilers-os', hour: 8, points: 439, commentsCount: 176, hnRank: 1,
        summary: 'A regional health IT cooperative flashed clean-room open firmware onto four thousand retired office desktops, extending service life by five years and trimming boot times to four seconds.',
        keyPoints: ['4,000 refurbished desktops extended by 5 years.', 'Boot times dropped from 28 seconds to 4 seconds.'],
        oneLine: 'Open-source firmware extended 4,000 refurbished clinic workstations by five years with 4-second boots.',
        comments: [
          { id: '903001', author: 'elena_fw', text: 'Replacing abandoned vendor BIOS images with reproducible open firmware turns five-year-old hardware into the most trustworthy machines in the building.' },
          { id: '903002', author: 'kofi_it', text: 'Our biggest win was predictable remote serial consoles — no more rolling carts across six clinics for a hung boot.' },
        ],
        discussion: {
          narrative: 'IT administrators highlighted reproducible firmware builds and headless serial consoles as practical reasons to keep refurbished desktops in service rather than buying locked replacements.',
          themes: ['Right-to-repair firmware', 'Public-sector IT'],
          pushback: 'Some noted initial motherboard porting still demands specialized SPI flashing rigs.',
          corrections: '',
          quotes: [{ author: 'elena_fw', text: 'Replacing abandoned vendor BIOS images with reproducible open firmware turns five-year-old hardware into the most trustworthy machines in the building.', commentId: '903001' }],
        },
      },
      leadB: {
        slug: 'd3-cities-bus-depot',
        section: 'Cities', sourceKey: 'feed:rail-ferry',
        title: 'Overhead pantograph bus depot charges 80 coaches overnight using rooftop solar and off-peak wind',
        url: 'https://rail-ferry.example/2026/12/overhead-pantograph-bus-depot',
        topic: 'transit-rail', secondaryTopic: 'grid-storage', hour: 11,
        summary: 'Suspended charging rails cleared depot aisle clutter and let dispatchers schedule smart load-balancing across eighty electric buses without tripping substation limits.',
        keyPoints: ['80 coaches balanced automatically overnight.', 'Overhead rails free floor space for maintenance crews.'],
        oneLine: 'Overhead pantograph rails charge 80 municipal electric buses overnight with automated load balancing.',
      },
      leadC: {
        slug: 'd3-pol-procurement',
        section: 'Policy', sourceKey: 'feed:northbridge-policy',
        title: 'City auditors publish plain-language ledger of every software license renewal over $25,000',
        url: 'https://northbridge-policy.example/2026/12/city-software-license-ledger',
        topic: 'privacy-policy', hour: 14,
        summary: 'Making annual SaaS renewal escalations visible in one machine-readable CSV prompted three departments to consolidate duplicate ticketing tools and fund shared open-source maintenance.',
        keyPoints: ['Machine-readable ledger of software renewals over $25,000.', 'Identified $1.9M in duplicate departmental subscriptions.'],
        oneLine: 'An open municipal software-renewal ledger uncovered $1.9M in overlapping subscriptions.',
      },
      topicTitle: 'Refurbished workstations and open firmware',
      topicSummary: 'System builders compared SPI clip flashers, open-firmware board support lists, and clinic hardware lifecycles.',
      topicAxis: 'hardware-repair',
      summary: 'Open-source firmware for 4,000 refurbished clinic workstations leads today, alongside an 80-bus pantograph charging depot and a municipal software-renewal ledger. People you follow on Bluesky and Mastodon discussed refurbished workstations and open firmware.',
    },
  };

  const f = flagships[dayIndex]!;
  const stories: DemoStorySpec[] = [f.leadA, f.leadB, f.leadC, ...expandBankForDay(dayIndex)];
  const socialPosts: DemoSocialPostSpec[] = [
    {
      id: `d${dayIndex}-bsky-1`, network: 'bluesky', feedKey: 'bsky:following', handle: 'tomas-k.demo.example', name: 'Tomas K.',
      url: `https://pds.demo.example/profile/tomas-k.demo.example/post/3ld${dayIndex}01`,
      text: `Great practical write-up on ${f.leadA.title.toLowerCase()}.`,
      quotable: true, engagement: 35, topic: f.leadA.topic, storySlug: f.leadA.slug, matchMethod: 'link',
    },
    {
      id: `d${dayIndex}-bsky-2`, network: 'bluesky', feedKey: 'bsky:civic', handle: 'linnea-holm.demo.example', name: 'Linnea Holm',
      url: `https://pds.demo.example/profile/linnea-holm.demo.example/post/3ld${dayIndex}02`,
      text: `Concrete numbers and honest field lessons here — worth bookmarking.`,
      quotable: true, engagement: 26, topic: f.leadA.topic, storySlug: f.leadA.slug, matchMethod: 'meaning',
    },
    {
      id: `d${dayIndex}-masto-1`, network: 'mastodon', feedKey: 'masto:home', handle: 'nadia@mastodon.demo.example', name: 'Nadia S.',
      url: `https://mastodon.demo.example/@nadia/1138${dayIndex}001`,
      text: `Sharing notes on ${f.topicTitle.toLowerCase()} with our local repair group tonight.`,
      quotable: true, engagement: 28, topic: f.topicAxis, clusterKey: `d${dayIndex}-topic`,
    },
    {
      id: `d${dayIndex}-bsky-3`, network: 'bluesky', feedKey: 'bsky:following', handle: 'priya-r.demo.example', name: 'Priya R.',
      url: `https://pds.demo.example/profile/priya-r.demo.example/post/3ld${dayIndex}03`,
      text: `Adding our neighborhood measurements to the ${f.topicTitle.toLowerCase()} thread.`,
      quotable: true, engagement: 21, topic: f.topicAxis, clusterKey: `d${dayIndex}-topic`,
    },
    {
      id: `d${dayIndex}-masto-2`, network: 'mastodon', feedKey: 'masto:urbanism', handle: 'devon@mastodon.demo.example', name: 'Devon P.',
      url: `https://mastodon.demo.example/@devon/1138${dayIndex}002`,
      text: `Good roundup on ${f.topicTitle.toLowerCase()} — simple open tools keep winning.`,
      quotable: true, engagement: 19, topic: f.topicAxis, clusterKey: `d${dayIndex}-topic`,
    },
  ];

  return {
    dayOffset: dayIndex - 4,
    stories,
    socialPosts,
    reactions: [
      {
        storySlug: f.leadA.slug,
        reactions: [
          {
            network: 'bluesky',
            gist: `People you follow on Bluesky highlighted the concrete field numbers in ${f.leadA.title}.`,
            stance: 'supportive',
            quotePostIds: [`d${dayIndex}-bsky-1`],
          },
        ],
      },
    ],
    socialTopics: [
      {
        key: `d${dayIndex}-topic`,
        title: f.topicTitle,
        summary: f.topicSummary,
        topic: f.topicAxis,
        linkPostIds: [`d${dayIndex}-masto-1`, `d${dayIndex}-bsky-3`],
      },
    ],
    openingSummary: f.summary,
    judgedPairs: [],
  };
}

export function buildAllDayPlans(
  pairMeaningVecs: [number[], number[]],
  pairJudgedYesVecs: [number[], number[]],
  pairJudgedNoVecs: [number[], number[]],
): DemoDayPlan[] {
  return [
    buildEarlierDayPlan(0),
    buildEarlierDayPlan(1),
    buildEarlierDayPlan(2),
    buildEarlierDayPlan(3),
    buildLatestDayPlan(pairMeaningVecs, pairJudgedYesVecs, pairJudgedNoVecs),
  ];
}
