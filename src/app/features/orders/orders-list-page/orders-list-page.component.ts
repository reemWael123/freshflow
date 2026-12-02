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
import { debounceTime, distinctUntilChanged } from 'rxjs';
import { OrderFilter, OrderStatus } from '../../../core/models';
import { OperationsStore, OrderListRow } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';
import { EgpCurrencyPipe } from '../../../shared/pipes/egp-currency.pipe';

type SortField = 'id' | 'requestedDeliveryDate' | 'creditReservation' | 'status';

@Component({
  selector: 'ff-orders-list-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent,
    EgpCurrencyPipe
  ],
  templateUrl: './orders-list-page.component.html',
  styleUrl: './orders-list-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class OrdersListPageComponent implements OnInit {
  readonly store = inject(OperationsStore);
  private readonly route = inject(ActivatedRoute);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  readonly statusOptions: readonly (OrderStatus | 'ALL')[] = [
    'ALL',
    'PENDING_REVIEW',
    'APPROVED',
    'PARTIALLY_ALLOCATED',
    'ALLOCATED',
    'PARTIALLY_FULFILLED',
    'FULFILLED',
    'ON_HOLD'
  ];

  readonly filterForm = this.fb.nonNullable.group({
    search: [''],
    status: ['ALL' as OrderStatus | 'ALL'],
    customerId: [''],
    alertType: [''],
    deliveryDate: ['']
  });

  readonly sortField = signal<SortField>('requestedDeliveryDate');
  readonly sortDir = signal<'asc' | 'desc'>('asc');
  readonly page = signal(1);
  readonly pageSize = 8;

  private readonly deliveryDateFilter = signal('');

  readonly sortedRows = computed<readonly OrderListRow[]>(() => {
    const dateFilter = this.deliveryDateFilter();
    let rows = this.store.filteredOrderRows().slice();
    if (dateFilter) {
      rows = rows.filter((r) => r.order.requestedDeliveryDate === dateFilter);
    }

    const field = this.sortField();
    const dir = this.sortDir() === 'asc' ? 1 : -1;

    return rows.sort((a, b) => {
      if (field === 'creditReservation') {
        return (a.order.creditReservation - b.order.creditReservation) * dir;
      }
      return String(a.order[field]).localeCompare(String(b.order[field])) * dir;
    });
  });

  readonly totalPages = computed(() =>
    Math.max(1, Math.ceil(this.sortedRows().length / this.pageSize))
  );

  readonly pagedRows = computed(() => {
    const safePage = Math.min(this.page(), this.totalPages());
    const start = (safePage - 1) * this.pageSize;
    return this.sortedRows().slice(start, start + this.pageSize);
  });

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const deliveryDate = qp.get('deliveryDate') ?? '';
        this.filterForm.patchValue(
          {
            search: qp.get('search') ?? '',
            status: (qp.get('status') as OrderStatus | 'ALL') ?? 'ALL',
            customerId: qp.get('customerId') ?? '',
            alertType: qp.get('alertType') ?? '',
            deliveryDate
          },
          { emitEvent: false }
        );
        this.deliveryDateFilter.set(deliveryDate);
        this.page.set(1);
        this.triggerSearch();
      });

    this.filterForm.valueChanges
      .pipe(
        debounceTime(180),
        distinctUntilChanged((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        takeUntilDestroyed(this.destroyRef)
      )
      .subscribe(() => {
        this.page.set(1);
        this.deliveryDateFilter.set(this.filterForm.controls.deliveryDate.value);
        this.triggerSearch();
      });
  }

  triggerSearch(): void {
    const raw = this.filterForm.getRawValue();
    const filter: OrderFilter = {
      search: raw.search.trim() || undefined,
      status: raw.status,
      customerId: raw.customerId || undefined,
      alertType: (raw.alertType as OrderFilter['alertType']) || undefined
    };
    this.store.searchOrders(filter);
  }

  toggleSort(field: SortField): void {
    if (this.sortField() === field) {
      this.sortDir.update((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      this.sortField.set(field);
      this.sortDir.set('asc');
    }
  }

  resetFilters(): void {
    this.filterForm.setValue({
      search: '',
      status: 'ALL',
      customerId: '',
      alertType: '',
      deliveryDate: ''
    });
    this.deliveryDateFilter.set('');
    this.page.set(1);
  }

  prevPage(): void {
    this.page.update((p) => Math.max(1, p - 1));
  }

  nextPage(): void {
    this.page.update((p) => Math.min(this.totalPages(), p + 1));
  }
}
