import type { CtaExtension, DetailedTimingDescriptor, Edid } from '../edid/types.ts'
import { blankEdid, emptyCta } from '../edid/defaults.ts'
import { dtdLimit } from '../edid/encode.ts'
import type { SignalOptions } from '../link.ts'
import { tmdsCharacterRateHz } from '../link.ts'
import type { Timing } from '../timing/types.ts'
import { hFreq, vFreq } from '../timing/types.ts'

/**
 * Analog Way compatibility mode: an EDID shaped the way Analog Way's own EDID
 * Editor (v3.0.20, macOS) shapes one.
 *
 * Why it exists: a 3840x1080@50 EDID from this tool's default path did not work
 * on site, and the same mode from the AW editor did. The default path had two
 * habits the AW one does not: CVT reduced blanking v2 (80 px of horizontal
 * blanking, which plenty of sources and receivers will not generate or lock
 * to), and no CTA-861 extension for a mode that is not a VIC (so an HDMI source
 * saw a DVI sink).
 *
 * What the AW editor writes, read off six EDIDs it made (they are the fixtures
 * in `__tests__/fixtures/analog-way/`, and analog-way.test.ts checks this
 * module against them field by field):
 *
 *  - A custom mode is CVT reduced blanking v1 by default, or CVT standard
 *    blanking with its RB switch off. Never RB v2. A standard format is the
 *    CTA VIC, flagged native in a video data block.
 *  - HDMI: EDID 1.3. Base block features: sRGB, preferred timing, GTF
 *    supported (the 1.3 meaning of bit 0); RGB 4:4:4 only.
 *  - Range limits 23-240 Hz and 15-255 kHz whatever the mode, "default GTF".
 *  - Always a CTA-861 revision 3 extension: basic audio, 2-channel LPCM at
 *    44.1/48 kHz and 16/20/24-bit, an HDMI 1.4 VSDB and an HDMI Forum VSDB with
 *    SCDC present. No detailed timings in the extension.
 *  - DisplayPort: EDID 1.4 with the DisplayPort interface and the bit depth in
 *    byte 20, and a CTA extension carrying only the audio block.
 *
 * Where the AW editor writes something invalid, this writes the valid value
 * instead, so the output is AW-shaped rather than an AW byte copy:
 *
 *  - Its detailed timings set stereo bits at random (0x7a, 0x3e, 0x3a seen);
 *    this writes no stereo.
 *  - It rounds the range descriptor's clock to the nearest 10 MHz, so a
 *    221.2 MHz mode was stated as 220; this rounds up.
 *  - It writes the pixel clock into the HDMI 1.4 VSDB even above the field's
 *    340 MHz ceiling (535 MHz for 4K60), and into the Forum block's TMDS rate
 *    below 340 MHz, where the spec wants 0. This caps the first at 340 and
 *    zeroes the second below 340, and states the rate the signal really needs,
 *    bit depth included.
 *  - It stamps its own manufacturer id (ANW); this keeps the tool's own.
 *  - It writes a fixed 50x31 cm / 355x200 mm screen size whatever the aspect;
 *    this states one at 0.25 mm a pixel, so a 32:9 mode is a 32:9 screen.
 *  - It gives the HDMI VSDB physical address 0.0.0.0, the root display's own
 *    address; this keeps the tool's 1.0.0.0. It only matters to CEC.
 *
 * What it does not do: anything a TMDS link cannot carry. DSC, VRR or a mode
 * above 600 MHz TMDS needs FRL, which the AW editor's wizard never offers;
 * `analogWayEdid` returns null for those and the caller builds the ordinary way.
 */

export type Plug = 'hdmi' | 'displayport'

export interface AnalogWayOptions {
  name: string
  signal: SignalOptions
  plug: Plug
  /** The CTA VIC the timing is, when it is one. */
  vic?: number
  productCode: number
  serialNumber: number
}

export interface AnalogWayResult {
  edid: Edid
  notes: string[]
}

/** The AW editor's wizard defaults for audio, which every one of its EDIDs carried. */
const AW_AUDIO = { format: 1, channels: 2, rates: [44.1, 48], lpcmDepths: [16, 20, 24] }

/** Rounded up to the 5 MHz step the HDMI blocks store. */
const ceil5 = (mhz: number) => Math.ceil(mhz / 5) * 5

/** Physical size at a 0.25 mm pixel pitch, so the screen has the mode's aspect. */
const PITCH_MM = 0.25

/**
 * Why this mode cannot be built AW-style, or null when it can.
 * Exported so the page can say so before anyone presses Calculate.
 */
export function analogWayBlocker(timing: Timing, signal: SignalOptions, plug: Plug): string | null {
  const dtd = dtdLimit(timing)
  if (dtd) return `the mode cannot be a detailed timing descriptor (${dtd}), and the AW editor has no other way to state one`
  if (signal.dsc) return 'DSC needs an HDMI 2.1 FRL link, which the AW editor never describes'
  if (signal.vrr) return 'variable refresh is an HDMI 2.1 capability the AW editor never describes'
  if (plug === 'hdmi') {
    const tmdsMHz = tmdsCharacterRateHz(timing, signal) / 1e6
    if (tmdsMHz > 600) return `it needs ${tmdsMHz.toFixed(1)} MHz of TMDS, above HDMI 2.0's 600, so it needs FRL`
    if (signal.format === 'ycbcr420') return 'YCbCr 4:2:0 is listed per VIC in a block the AW editor does not write'
  }
  return null
}

export function analogWayEdid(timing: Timing, opts: AnalogWayOptions): AnalogWayResult | null {
  const { signal: s, plug, vic } = opts
  if (analogWayBlocker(timing, s, plug)) return null

  const notes: string[] = []
  const e = blankEdid()
  e.productCode = opts.productCode
  e.serialNumber = opts.serialNumber

  const rate = vFreq(timing)
  const lineKHz = hFreq(timing) / 1000
  const clockMHz = timing.pixelClockHz / 1e6

  // ---------------------------------------------------------- base block
  const hMm = Math.round(timing.hActive * PITCH_MM)
  const vMm = Math.round((timing.interlaced ? timing.vActive * 2 : timing.vActive) * PITCH_MM)
  e.screenWidthCm = Math.min(255, Math.max(1, Math.round(hMm / 10)))
  e.screenHeightCm = Math.min(255, Math.max(1, Math.round(vMm / 10)))

  // A 1.3 range descriptor has no offset flags, so nothing above 255 Hz or
  // 255 kHz can be stated in it. Only a very fast mode gets there (4K120's line
  // rate is 270 kHz); it goes out as 1.4, which can.
  const fitsV13 = rate <= 255 && lineKHz <= 255
  if (plug === 'hdmi' && fitsV13) {
    e.revision = 3
    // Byte 20 in 1.3 is only "digital"; depth and interface are 1.4 fields.
    e.input = { kind: 'digital', bitDepth: 'undefined', interface: 'undefined' }
  } else {
    e.revision = 4
    e.input = {
      kind: 'digital',
      bitDepth: s.bpc,
      interface: plug === 'displayport' ? 'displayport' : 'hdmi-a',
    }
    if (plug === 'hdmi') {
      notes.push(
        `At ${rate.toFixed(0)} Hz and ${lineKHz.toFixed(1)} kHz the mode is beyond what an EDID 1.3 range descriptor can state, ` +
          'so this went out as EDID 1.4, which the AW editor uses only for DisplayPort.',
      )
    }
  }

  e.features = {
    standby: false,
    suspend: false,
    activeOff: false,
    colorEncoding:
      s.format === 'ycbcr444' ? 'rgb444-ycrcb444-ycrcb422' : s.format === 'ycbcr422' ? 'rgb444-ycrcb422' : 'rgb444',
    srgbDefault: true,
    preferredTimingIsNative: true,
    // Bit 0: "GTF supported" in 1.3, "continuous frequency" in 1.4. AW sets it in both.
    continuousFrequency: true,
  }

  const dtd: DetailedTimingDescriptor = {
    kind: 'dtd',
    timing,
    hSizeMm: Math.min(4095, hMm),
    vSizeMm: Math.min(4095, vMm),
    hBorder: 0,
    vBorder: 0,
    syncType: 'digital-separate',
    stereo: 'none',
  }

  e.descriptors = [
    dtd,
    {
      kind: 'range',
      // AW's fixed window, stretched only if the mode lies outside it.
      minVerticalHz: Math.min(23, Math.max(1, Math.floor(rate))),
      maxVerticalHz: Math.max(240, Math.ceil(rate)),
      minHorizontalKHz: Math.min(15, Math.max(1, Math.floor(lineKHz))),
      maxHorizontalKHz: Math.max(255, Math.ceil(lineKHz)),
      maxPixelClockMHz: clockMHz,
      support: 'default-gtf',
    },
    { kind: 'name', text: opts.name.slice(0, 13) },
    { kind: 'dummy' },
  ]

  // ------------------------------------------------------------ CTA block
  const cta: CtaExtension = emptyCta()
  cta.revision = 3
  cta.basicAudio = true
  cta.audioDescriptors = [{ ...AW_AUDIO, rates: [...AW_AUDIO.rates], lpcmDepths: [...AW_AUDIO.lpcmDepths] }]
  cta.ycbcr444 = s.format === 'ycbcr444'
  cta.ycbcr422 = s.format === 'ycbcr444' || s.format === 'ycbcr422'
  if (vic !== undefined) cta.videoDescriptors = [{ vic, native: vic <= 64 }]

  if (plug === 'hdmi') {
    // The field-proven AW EDID had underscan set; the later ones did not. The
    // one that worked on site is the one followed.
    cta.underscanIt = true
    const tmdsMHz = tmdsCharacterRateHz(timing, s) / 1e6
    cta.hdmiVsdb = {
      physicalAddress: [1, 0, 0, 0],
      supportsAi: false,
      deepColor30: s.bpc >= 10,
      deepColor36: s.bpc >= 12,
      deepColor48: s.bpc >= 16,
      deepColorY444: s.bpc > 8 && s.format === 'ycbcr444',
      dviDual: false,
      maxTmdsClockMHz: Math.min(340, ceil5(tmdsMHz)),
    }
    cta.hdmiForumVsdb = {
      version: 1,
      maxTmdsCharacterRateMHz: tmdsMHz > 340 ? ceil5(tmdsMHz) : 0,
      scdcPresent: true,
      rrCapable: false,
      lte340ScrambleSupported: false,
      deepColor420_30: false,
      deepColor420_36: false,
      deepColor420_48: false,
      maxFrlRate: 0,
      dscCapable: false,
      dsc10bpc: false,
      dsc12bpc: false,
      dscNative420: false,
      dscAllBpp: false,
      dscMaxFrlRate: 0,
      dscMaxSlices: 0,
      dscTotalChunkKBytes: 0,
      vrrMin: 0,
      vrrMax: 0,
      qmsSupported: false,
      qmsTfrMin: false,
      qmsTfrMax: false,
      allmSupported: false,
      fvaSupported: false,
      cnmVrr: false,
      cinemaVrr: false,
      mDelta: false,
    }
  } else {
    cta.underscanIt = false
  }

  e.extensions.push(cta)
  return { edid: e, notes }
}
