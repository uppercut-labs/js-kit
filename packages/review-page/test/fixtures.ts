import type { Manifest } from '../src/index.js';

export function sampleManifest(): Manifest {
  return {
    id: 'sample-page',
    title: 'Sample review',
    summary: 'Two clips and a question.',
    questions: [
      {
        id: 'post',
        prompt: 'Which clips go up?',
        type: 'multi',
        options: [
          { value: 'c1', label: 'Clip one', detail: 'Unlisted' },
          { value: 'c2', label: 'Clip two' },
        ],
        default: ['c1'],
      },
      {
        id: 'when',
        prompt: 'When?',
        type: 'choice',
        options: [{ value: 'mon', label: 'Monday' }, { value: 'tue', label: 'Tuesday' }],
        default: 'mon',
        sections: [{ heading: 'Schedule', list: ['Monday is the launch post', 'Tuesday follows the newsletter'] }],
        media: [
          { kind: 'video', src: 'media/question-cut.mp4', poster: 'media/question-cut.jpg', caption: 'The Monday cut' },
          { kind: 'image', src: 'media/calendar.png', caption: 'The posting calendar' },
        ],
      },
      { id: 'notes', prompt: 'Anything else', type: 'text' },
    ],
    items: [
      {
        id: 'c1',
        kind: 'video',
        title: 'Clip one',
        src: 'media/clip.mp4',
        poster: 'media/clip.jpg',
        status: 'Ready',
        facts: ['0:12', '1080x1920'],
        downloads: [{ label: 'Voice only', src: 'media/voice.mp4' }],
        sections: [
          { heading: 'Suggested title', text: 'A title', copy: true },
          { heading: 'Logos', table: [['At', 'Logos'], ['0:01', 'One, two']] },
          { heading: 'Notes', list: ['first', 'second'] },
        ],
      },
      { id: 'c2', kind: 'link', title: 'Running app', href: 'https://example.com/app' },
      { id: 'c3', kind: 'file', title: 'Project file', src: 'media/project.zip' },
    ],
    footer: 'Built for a test.',
  };
}
