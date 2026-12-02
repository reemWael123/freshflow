import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

@Component({
  selector: 'ff-empty-state',
  standalone: true,
  templateUrl: './empty-state.component.html',
  styleUrl: './empty-state.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class EmptyStateComponent {
  readonly title = input.required<string>();
  readonly description = input<string>('');
  readonly loading = input<boolean>(false);
  readonly actionLabel = input<string | null>(null);

  readonly action = output<void>();
}
