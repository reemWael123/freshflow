import { Pipe, PipeTransform } from '@angular/core';

@Pipe({
  name: 'egpCurrency',
  standalone: true
})
export class EgpCurrencyPipe implements PipeTransform {
  transform(value: number | null | undefined, showSign = false): string {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      return '—';
    }
    const formatted = Math.abs(value).toLocaleString('en-US', {
      minimumFractionDigits: value % 1 === 0 ? 0 : 2,
      maximumFractionDigits: 2
    });
    const sign = value < 0 ? '-' : showSign && value > 0 ? '+' : '';
    return `${sign}${formatted} EGP`;
  }
}
