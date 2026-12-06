export const AUDIO_SAMPLE_RATE = 16_000;
export const AUDIO_FFT_SIZE = 1024;
const HALF = AUDIO_FFT_SIZE / 2;

/** Compare neighboring spectral peaks. Rank comparisons are insensitive to gain. */
export function computeAudioPeakHash(decibels: ArrayLike<number>): string {
  if (decibels.length !== HALF) throw new RangeError("Unexpected FFT bin count");
  const peaks: number[] = [];
  for (let band = 0; band < 65; band++) {
    const start = 3 + band * 4;
    let peak = -Infinity;
    for (let bin = start; bin < start + 4; bin++) peak = Math.max(peak, decibels[bin]);
    peaks.push(peak);
  }
  if (Math.max(...peaks) < -75) return "";
  let hash = 0n;
  for (let band = 0; band < 64; band++) {
    hash = (hash << 1n) | (peaks[band] > peaks[band + 1] ? 1n : 0n);
  }
  return hash.toString(16).padStart(16, "0");
}

/** Equivalent to a Web Audio AnalyserNode's Blackman-windowed spectrum. */
export function computePcmAudioHash(samples: ArrayLike<number>, start: number): string {
  const real = new Float64Array(AUDIO_FFT_SIZE);
  const imag = new Float64Array(AUDIO_FFT_SIZE);
  for (let index = 0, reversed = 0; index < AUDIO_FFT_SIZE; index++) {
    const phase = 2 * Math.PI * index / AUDIO_FFT_SIZE;
    const window = 0.42 - 0.5 * Math.cos(phase) + 0.08 * Math.cos(2 * phase);
    real[reversed] = (samples[start + index] ?? 0) * window;
    let bit = HALF;
    while (bit && (reversed & bit)) {
      reversed ^= bit;
      bit >>= 1;
    }
    reversed ^= bit;
  }

  for (let width = 2; width <= AUDIO_FFT_SIZE; width *= 2) {
    const half = width / 2;
    for (let offset = 0; offset < half; offset++) {
      const angle = -2 * Math.PI * offset / width;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      for (let left = offset; left < AUDIO_FFT_SIZE; left += width) {
        const right = left + half;
        const re = real[right] * cos - imag[right] * sin;
        const im = real[right] * sin + imag[right] * cos;
        real[right] = real[left] - re;
        imag[right] = imag[left] - im;
        real[left] += re;
        imag[left] += im;
      }
    }
  }

  const bins = new Float32Array(HALF);
  for (let bin = 0; bin < HALF; bin++) {
    bins[bin] = 20 * Math.log10(Math.hypot(real[bin], imag[bin]) / AUDIO_FFT_SIZE);
  }
  return computeAudioPeakHash(bins);
}
