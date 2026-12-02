import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { OperationsStore } from '../../../core/state/operations.store';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';
import { EgpCurrencyPipe } from '../../../shared/pipes/egp-currency.pipe';

@Component({
  selector: 'ff-customers-list-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    EmptyStateComponent,
    EgpCurrencyPipe
  ],
  templateUrl: './customers-list-page.component.html',
  styleUrl: './customers-list-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class CustomersListPageComponent implements OnInit {
  readonly store = inject(OperationsStore);
  private readonly route = inject(ActivatedRoute);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  readonly filterForm = this.fb.nonNullable.group({
    search: [''],
    status: ['ALL' as 'ALL' | 'ACTIVE' | 'ON_HOLD'],
    alertsOnly: [false]
  });

  private readonly filterTick = signal(0);

  readonly rows = computed(() => {
    this.filterTick();
    const raw = this.filterForm.getRawValue();
    const q = raw.search.trim().toLowerCase();
    const creditMap = this.store.customerCreditMap();
    const agreements = this.store.pricingAgreements();
    const orders = this.store.orders();

    return this.store
      .customers()
      .map((customer) => ({
        customer,
        credit: creditMap.get(customer.id)!,
        agreementsCount: agreements.filter((a) => a.customerId === customer.id).length,
        ordersCount: orders.filter((o) => o.customerId === customer.id).length
      }))
      .filter((row) => {
        if (
          q &&
          !row.customer.name.toLowerCase().includes(q) &&
          !row.customer.id.toLowerCase().includes(q) &&
          !row.customer.type.toLowerCase().includes(q)
        ) {
          return false;
        }
        if (raw.status !== 'ALL' && row.customer.status !== raw.status) {
          return false;
        }
        if (
          raw.alertsOnly &&
          !row.credit.isAccountOnHold &&
          !row.credit.isCreditLimitExceeded &&
          row.credit.warnings.length === 0
        ) {
          return false;
        }
        return true;
      });
  });

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const alertsOnly = qp.get('alertsOnly') === 'true';
        this.filterForm.controls.alertsOnly.setValue(alertsOnly, { emitEvent: false });
        this.filterTick.update((n) => n + 1);
      });

    this.filterForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.filterTick.update((n) => n + 1));
  }

  resetFilters(): void {
    this.filterForm.setValue({ search: '', status: 'ALL', alertsOnly: false });
  }
}
