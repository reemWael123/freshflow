import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

export type AlertTone = 'info' | 'success' | 'warning' | 'danger' | 'conflict';

@Component({
  selector: 'ff-alert-banner',
  standalone: true,
  templateUrl: './alert-banner.component.html',
  styleUrl: './alert-banner.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AlertBannerComponent {
  readonly tone = input<AlertTone>('info');
  readonly title = input.required<string>();
  readonly message = input<string | null>(null);
  readonly actionLabel = input<string | null>(null);
  readonly dismissible = input<boolean>(false);

  readonly action = output<void>();
  readonly dismissed = output<void>();
}
