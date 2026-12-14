import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { escapeHtml, renderPage } from '../src/index.js';
import { approvalCopy, approvalRequestManifest } from './fixtures.js';

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const renderer = readFileSync(new URL('../src/page.ts', import.meta.url), 'utf8');

/** Phrases that hide who acts, or that treat posting as already authorized. */
const AMBIGUOUS = ['Pick the ones that go up', 'Which clips go up?', 'Ready to post', 'Changes not sent yet', 'There is nothing to review'];

function scriptOf(html: string): string {
  return html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
}

describe('agent-to-owner approval copy', () => {
  it('documents the approval request as the agent naming the action it authorizes', () => {
    expect(readme).toContain(approvalCopy.summary);
    expect(readme).toContain(approvalCopy.publishPrompt);
    expect(readme).toContain(approvalCopy.openingPrompt);
    expect(readme).toContain(approvalCopy.dayPrompt);
    expect(readme).toContain(approvalCopy.notesPrompt);
    expect(readme).toContain(approvalCopy.status);
    expect(readme).toContain(approvalCopy.footer);
    expect(readme).toContain(approvalCopy.deliverableTitle);
    for (const option of approvalCopy.ownerOptions) expect(readme).toContain(option);
    for (const phrase of AMBIGUOUS) expect(readme, phrase).not.toContain(phrase);
    expect(approvalCopy.summary).toBe("I've prepared these launch cuts. If you approve a cut, I'll publish it.");
    expect(approvalCopy.status).toBe("I've finished this cut. If you approve it, I'll publish it.");
  });

  it('renders that request to the owner and keeps owner choices and the deliverable in their own voice', () => {
    const html = renderPage(approvalRequestManifest());
    expect(html).toContain(`<p class="lead">${escapeHtml(approvalCopy.summary)}</p>`);
    expect(html).toContain(`<p class="status">${escapeHtml(approvalCopy.status)}</p>`);
    expect(html).toContain(`<legend>${approvalCopy.openingPrompt}</legend>`);
    expect(html).toContain(`<p class="section-text" id="copy-0-0">${approvalCopy.deliverableTitle}</p>`);
    expect(html).toContain('<footer><p>I cut these from the launch recordings.</p></footer>');
    for (const option of approvalCopy.ownerOptions) {
      expect(html).toContain(`<span>${option}</span>`);
    }
    expect(html).toContain('value="approved"');
    expect(html).toContain('value="changes"');
    expect(html).toContain('<span>Approve</span>');
    expect(html).toContain('<span>Needs changes</span>');
    expect(html).not.toContain("I've titled");
    expect(html).not.toContain("I'll retitle");
  });

  it('asks what to change in the agent voice and keeps each note tied to its item', () => {
    const html = renderPage(approvalRequestManifest());
    expect(html).toContain(
      '<label class="note-label" for="note-0">What would you like me to change?<span class="visually-hidden"> Intro cut</span></label>',
    );
    expect(html).toContain('<textarea id="note-0" name="note-0" rows="3"></textarea>');
    expect(html).toContain(
      '<label class="note-label" for="note-1">What would you like me to change?<span class="visually-hidden"> Demo still</span></label>',
    );
    expect(html).toContain('aria-label="Copy Suggested title"');
    expect(renderer).toContain('value="approved"');
    expect(renderer).toContain('value="changes"');
    for (const phrase of AMBIGUOUS) expect(renderer, phrase).not.toContain(phrase);
  });
});

describe('fixed page copy', () => {
  it('uses the agent for the ask and for what archiving will do, and system lines for save state', () => {
    const html = renderPage(approvalRequestManifest());
    const script = scriptOf(html);
    expect(() => new Function(script)).not.toThrow();

    expect(html).toContain("Archive this page when you're finished reviewing. After you archive it, I won't take more answers.");
    expect(html).toContain("Archive this page now? After you archive it, I won't take more answers.");
    expect(html).toContain('<strong>This page is archived<span id="archived-at"></span>.</strong> I won\'t take more answers.<span id="archived-last"></span>');
    expect(html).toContain('>Archive page</button>');
    expect(html).toContain('>Archive</button>');
    expect(html).toContain('>Keep open</button>');
    expect(html).toContain('>Send</button>');
    expect(html).toContain('<legend>Verdict</legend>');
    expect(html).toContain('<p id="send-status" role="status">Not sent yet.</p>');
    expect(html).toContain('role="alert"');
    expect(html).toContain('<noscript><p class="notice">Sending answers needs JavaScript.</p></noscript>');

    expect(script).toContain("if (at) $('archived-at').textContent = ' on ' + when(at);");
    expect(script).toContain(
      "last.textContent = sentAt ? ' The answers below are what you last sent on ' + when(sentAt) + '.' : ' No answers were sent.';",
    );
    expect(script).toContain("setStatus('Your edits are not sent yet. Last sent ' + when(sentAt) + '.');");
    expect(script).toContain("setStatus(sentAt ? 'Archived. Last sent ' + when(sentAt) + '.' : 'Archived. Nothing was sent.');");
    expect(script).toContain("return parts.length ? parts.join(', ') + '.' : 'Nothing marked.';");
    expect(script).toContain("if (approved) parts.push(approved + ' approved');");
    expect(script).toContain("if (changes) parts.push(changes + ' needs changes');");
    expect(script).toContain("if (data.answers && data.answers.sentAt) sentAt = data.answers.sentAt;");
    expect(script).toContain("setStatus('Sending…');");
    expect(script).toContain('What you entered is still here.');
    expect(script).toContain('The page could not reach its server.');
    expect(script).toContain('Earlier answers could not be loaded');
    expect(script).toContain("v === 'approved'");
    expect(script).toContain("v === 'changes'");
    expect(script).not.toContain('what was last sent');
    expect(html).not.toMatch(/\b(we|our|ours|let's)\b/i);
  });

  it('says when the agent has nothing for the owner to review', () => {
    const html = renderPage({ id: 'empty', title: 'Empty' });
    expect(html).toContain("I don't have anything for you to review on this page.");
    expect(html).not.toContain('value="approved"');
    expect(html).toContain("I won't take more answers.");
    expect(html).not.toMatch(/\b(we|our|ours|let's)\b/i);
    expect(() => new Function(scriptOf(html))).not.toThrow();
  });
});
