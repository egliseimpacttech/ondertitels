export function pickAudioRecordingMime(): string {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/mp4',
    'audio/ogg;codecs=opus',
  ];
  for (const type of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export type DubbingSegment = {
  blob: Blob;
  start: number;
  end: number;
  sourceOffset: number;
  gain?: number;
};

function encodeMonoWav(samples: Float32Array, sampleRate: number): Blob {
  const bytesPerSample = 2;
  const dataLength = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);
  const writeText = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      view.setUint8(offset + index, value.charCodeAt(index));
    }
  };

  writeText(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * bytesPerSample, true);
  view.setUint16(32, bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeText(36, 'data');
  view.setUint32(40, dataLength, true);

  for (let index = 0; index < samples.length; index += 1) {
    const sample = Math.max(-1, Math.min(1, samples[index]));
    view.setInt16(44 + index * bytesPerSample, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export async function encodeDubbingTimeline(segments: DubbingSegment[]): Promise<Blob> {
  if (!segments.length) throw new Error('No recorded audio segments are available.');
  const sampleRate = 24000;
  const audioContext = new AudioContext({ sampleRate });
  try {
    const decoded = await Promise.all(
      segments.map(async (segment) => ({
        segment,
        audio: await audioContext.decodeAudioData(await segment.blob.arrayBuffer()),
      })),
    );
    const duration = Math.max(...segments.map((segment) => segment.end));
    const mixed = new Float32Array(Math.ceil(duration * sampleRate));

    for (const { segment, audio } of decoded) {
      const sourceStart = Math.round(segment.sourceOffset * sampleRate);
      const timelineStart = Math.round(segment.start * sampleRate);
      const requestedFrames = Math.ceil((segment.end - segment.start) * sampleRate);
      const availableFrames = Math.max(0, audio.length - sourceStart);
      const frameCount = Math.min(requestedFrames, availableFrames, mixed.length - timelineStart);
      const source = audio.getChannelData(0);
      const gain = segment.gain ?? 1;
      for (let frame = 0; frame < frameCount; frame += 1) {
        const outputFrame = timelineStart + frame;
        mixed[outputFrame] += source[sourceStart + frame] * gain;
      }
    }

    return encodeMonoWav(mixed, sampleRate);
  } finally {
    await audioContext.close();
  }
}
