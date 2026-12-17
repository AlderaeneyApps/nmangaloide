import { ChangeDetectionStrategy, Component, computed, input, linkedSignal, signal } from '@angular/core';
import { IonButton, IonIcon, IonPopover, IonSearchbar } from '@ionic/angular';
import { TranslocoPipe } from '@jsverse/transloco';
import { addIcons } from 'ionicons';
import { filterOutline } from 'ionicons/icons';

import { TAG_TYPES, TagType } from '../../api';
import { SavedGallery, SavedTag, toCardItem } from '../../services/saved-galleries.service';
import { TagToggleComponent } from '../tag-toggle/tag-toggle.component';

function readTags(json: string | null): SavedTag[] {
  try {
    const tags: SavedTag[] = JSON.parse(json ?? '[]');
    return tags.filter(tag => Number.isInteger(tag?.id) && typeof tag.name === 'string' && TAG_TYPES.includes(tag.type as TagType));
  } catch {
    return [];
  }
}

@Component({
  selector: 'app-saved-tag-filter',
  templateUrl: './saved-tag-filter.component.html',
  styleUrls: ['./saved-tag-filter.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [IonButton, IonIcon, IonPopover, IonSearchbar, TranslocoPipe, TagToggleComponent],
})
export class SavedTagFilterComponent {
  readonly galleries = input.required<SavedGallery[]>();
  protected readonly anchor = signal<Event | null>(null);
  protected readonly query = signal('');

  // Sync adds favorites one at a time. Reuse unchanged rows without keeping
  // removed galleries or their covers alive.
  private readonly cache = new WeakMap<SavedGallery, { card: ReturnType<typeof toCardItem>; tags: Map<number, SavedTag> }>();
  private readonly rows = computed(() => this.galleries().map(gallery => {
    let row = this.cache.get(gallery);
    if (!row) {
      const tags = readTags(gallery.tags_json);
      row = { card: toCardItem(gallery), tags: new Map(tags.map(tag => [tag.id, tag])) };
      this.cache.set(gallery, row);
    }
    return row;
  }));

  readonly options = computed(() => {
    const options = new Map<number, SavedTag & { count: number }>();
    for (const { tags } of this.rows()) {
      for (const tag of tags.values()) {
        const option = options.get(tag.id);
        if (option) {
          option.count++;
        } else {
          options.set(tag.id, { ...tag, count: 1 });
        }
      }
    }
    return [...options.values()].sort((a, b) => a.name.localeCompare(b.name));
  });

  // Drop a selection when its last gallery leaves this list.
  readonly selected = linkedSignal<SavedTag[], number[]>({
    source: this.options,
    computation: (options, previous): number[] => {
      const ids = new Set(options.map(tag => tag.id));
      return previous?.value.filter(id => ids.has(id)) ?? [];
    },
  });

  protected readonly groups = computed(() => {
    const query = this.query().trim().toLowerCase();
    const matches = this.options().filter(tag => tag.name.toLowerCase().includes(query));
    return TAG_TYPES
      .map(type => ({ type, tags: matches.filter(tag => tag.type === type) }))
      .filter(group => group.tags.length > 0);
  });

  readonly items = computed(() => {
    const selected = this.selected();
    return this.rows().filter(row => selected.every(id => row.tags.has(id))).map(row => row.card);
  });

  constructor() {
    addIcons({ filterOutline });
  }

  toggle(id: number): void {
    this.selected.update(ids => ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id]);
  }

  clear(): void {
    this.selected.set([]);
    this.query.set('');
  }
}
