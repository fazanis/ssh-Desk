import type { Profile } from './shared';

export class ProfileDrag {
  private readonly blockedClicks = new WeakSet<HTMLButtonElement>();
  private gesture?: {
    handle: HTMLButtonElement;
    pointer: number;
    profile: Profile;
    startX: number;
    startY: number;
    x: number;
    y: number;
    preview?: HTMLElement;
    target?: HTMLElement;
    frame?: number;
  };

  constructor(
    private readonly pane: HTMLElement,
    private readonly root: HTMLElement,
    private readonly move: (profile: Profile, group: string) => void,
  ) {
    window.addEventListener('pointermove', this.pointerMove, true);
    window.addEventListener('pointerup', this.pointerUp, true);
    window.addEventListener('pointercancel', event => {
      if (this.gesture?.pointer === event.pointerId) this.clear();
    }, true);
    window.addEventListener('blur', () => this.clear());
  }

  get active() {
    return this.gesture !== undefined;
  }

  bind(handle: HTMLButtonElement, profile: Profile) {
    handle.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || this.gesture) return;
      this.blockedClicks.delete(handle);
      handle.setPointerCapture(event.pointerId);
      this.gesture = {
        handle, pointer: event.pointerId, profile, startX: event.clientX, startY: event.clientY,
        x: event.clientX, y: event.clientY,
      };
    });
    handle.addEventListener('click', event => {
      if (this.blockedClicks.delete(handle) && event.detail !== 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
  }

  private pointerMove = (event: PointerEvent) => {
    const current = this.gesture;
    if (!current || current.pointer !== event.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    if (!current.preview) {
      if (Math.hypot(current.x - current.startX, current.y - current.startY) < 7) return;
      this.blockedClicks.add(current.handle);
      const preview = document.createElement('div');
      preview.className = 'profile-drag-preview';
      preview.textContent = current.profile.name;
      preview.setAttribute('aria-hidden', 'true');
      current.preview = preview;
      document.body.append(preview);
      this.root.hidden = false;
      this.pane.classList.add('profile-dragging');
      current.frame = requestAnimationFrame(this.scroll);
    }
    this.highlight();
  };

  private pointerUp = (event: PointerEvent) => {
    const current = this.gesture;
    if (!current || current.pointer !== event.pointerId) return;
    current.x = event.clientX;
    current.y = event.clientY;
    if (current.preview) this.highlight();
    const target = current.target?.dataset.profileGroup;
    this.clear();
    if (target !== undefined) this.move(current.profile, target);
  };

  private highlight() {
    const current = this.gesture;
    if (!current?.preview) return;
    current.preview.style.left = Math.max(4, Math.min(current.x + 14, window.innerWidth - current.preview.offsetWidth - 4)) + 'px';
    current.preview.style.top = Math.max(4, current.y - current.preview.offsetHeight - 10) + 'px';
    const hit = document.elementFromPoint(current.x, current.y)?.closest<HTMLElement>('[data-profile-group]');
    const target = hit && this.pane.contains(hit) ? hit : undefined;
    if (current.target === target) return;
    current.target?.classList.remove('profile-drop-target');
    target?.classList.add('profile-drop-target');
    current.target = target;
  }

  private scroll = () => {
    const current = this.gesture;
    if (!current?.preview) return;
    const bounds = this.pane.getBoundingClientRect();
    if (current.x >= bounds.left && current.x <= bounds.right && current.y >= bounds.top && current.y <= bounds.bottom) {
      const before = this.pane.scrollTop;
      if (current.y < bounds.top + 36) this.pane.scrollTop -= 8;
      if (current.y > bounds.bottom - 36) this.pane.scrollTop += 8;
      if (this.pane.scrollTop !== before) this.highlight();
    }
    current.frame = requestAnimationFrame(this.scroll);
  };

  private clear() {
    const current = this.gesture;
    if (!current) return;
    this.gesture = undefined;
    if (current.frame !== undefined) cancelAnimationFrame(current.frame);
    current.target?.classList.remove('profile-drop-target');
    current.preview?.remove();
    this.root.hidden = true;
    this.pane.classList.remove('profile-dragging');
  }
}
