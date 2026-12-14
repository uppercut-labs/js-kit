import type { Manifest } from '../src/index.js';

/** Sentences from the README example. The page shows these to the owner in the agent's voice. */
export const approvalCopy = {
  summary: "I've prepared these launch cuts. If you approve a cut, I'll publish it.",
  publishPrompt: 'Which of these cuts should I publish?',
  openingPrompt: 'Which opening should I use in the launch post?',
  dayPrompt: 'Which day should I publish it?',
  notesPrompt: 'Anything else you want me to know?',
  status: "I've finished this cut. If you approve it, I'll publish it.",
  footer: 'I cut these from the launch recordings.',
  ownerOptions: ['Keep the long opening', 'Use the short opening', 'Neither, recut it'],
  deliverableTitle: 'What the launch looks like',
} as const;

/** A manifest whose owner-facing copy names the work and what approval authorizes. */
export function approvalRequestManifest(): Manifest {
  return {
    id: 'launch-clips',
    title: 'Launch clips',
    summary: approvalCopy.summary,
    questions: [
      {
        id: 'post',
        prompt: approvalCopy.publishPrompt,
        type: 'multi',
        options: [
          { value: 'intro', label: 'Intro cut', detail: '0:45' },
          { value: 'demo', label: 'Demo cut' },
        ],
        default: ['intro'],
      },
      {
        id: 'opening',
        prompt: approvalCopy.openingPrompt,
        type: 'choice',
        options: [
          { value: 'long', label: approvalCopy.ownerOptions[0] },
          { value: 'short', label: approvalCopy.ownerOptions[1] },
          { value: 'recut', label: approvalCopy.ownerOptions[2] },
        ],
      },
      {
        id: 'day',
        prompt: approvalCopy.dayPrompt,
        type: 'choice',
        options: [
          { value: 'mon', label: 'Monday' },
          { value: 'tue', label: 'Tuesday' },
        ],
      },
      { id: 'notes', prompt: approvalCopy.notesPrompt, type: 'text' },
    ],
    items: [
      {
        id: 'intro',
        kind: 'video',
        title: 'Intro cut',
        src: 'intro.mp4',
        poster: 'intro.jpg',
        status: approvalCopy.status,
        facts: ['0:45', '1080x1920'],
        sections: [{ heading: 'Suggested title', text: approvalCopy.deliverableTitle, copy: true }],
      },
      {
        id: 'demo',
        kind: 'image',
        title: 'Demo still',
        src: 'demo.png',
        alt: 'The demo frame at the dashboard',
        status: approvalCopy.status,
      },
    ],
    footer: approvalCopy.footer,
  };
}

export function sampleManifest(): Manifest {
  return {
    id: 'sample-page',
    title: 'Sample review',
    summary: "I've prepared two clips. If you approve a clip, I'll publish it.",
    questions: [
      {
        id: 'post',
        prompt: 'Which of these clips should I publish?',
        type: 'multi',
        options: [
          { value: 'c1', label: 'Clip one', detail: 'Unlisted' },
          { value: 'c2', label: 'Clip two' },
        ],
        default: ['c1'],
      },
      {
        id: 'when',
        prompt: 'Which day should I publish it?',
        type: 'choice',
        options: [{ value: 'mon', label: 'Monday' }, { value: 'tue', label: 'Tuesday' }],
        default: 'mon',
        sections: [{ heading: 'Schedule', list: ['Monday is the launch post', 'Tuesday follows the newsletter'] }],
        media: [
          { kind: 'video', src: 'media/question-cut.mp4', poster: 'media/question-cut.jpg', caption: 'The Monday cut' },
          { kind: 'image', src: 'media/calendar.png', caption: 'The posting calendar' },
        ],
      },
      { id: 'notes', prompt: 'Anything else you want me to know?', type: 'text' },
    ],
    items: [
      {
        id: 'c1',
        kind: 'video',
        title: 'Clip one',
        src: 'media/clip.mp4',
        poster: 'media/clip.jpg',
        status: "I've finished this clip. If you approve it, I'll publish it.",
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
    footer: 'I made this for a test.',
  };
}
