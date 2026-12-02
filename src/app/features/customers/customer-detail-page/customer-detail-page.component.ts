import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  OnInit
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import {
  calculateEffectivePrice,
  calculateOrderLineSubtotalChecked,
  comparePriceSnapshot,
  evaluateCustomerCreditExposure
} from '../../../core/domain';
import { ClockService } from '../../../core/services/clock.service';
import { OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';
import { EgpCurrencyPipe } from '../../../shared/pipes/egp-currency.pipe';

@Component({
  selector: 'ff-customer-detail-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent,
    EgpCurrencyPipe
  ],
  templateUrl: './customer-detail-page.component.html',
  styleUrl: './customer-detail-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class CustomerDetailPageComponent implements OnInit {
  readonly id = input.required<string>();
  readonly store = inject(OperationsStore);
  readonly clock = inject(ClockService);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  readonly priceSimForm = this.fb.nonNullable.group({
    target: ['PRICING_AGREEMENT' as 'PRODUCT_BASE_PRICE' | 'PRICING_AGREEMENT'],
    targetId: ['', [Validators.required]],
    newUnitPrice: [95, [Validators.required, Validators.min(0)]]
  });

  readonly customer = computed(() => this.store.customerById().get(this.id()) ?? null);

  readonly customerOrders = computed(() =>
    this.store.orders().filter((o) => o.customerId === this.id())
  );

  readonly creditExposure = computed(() => {
    const cust = this.customer();
    return cust ? evaluateCustomerCreditExposure(cust, this.customerOrders()) : null;
  });

  readonly agreements = computed(() =>
    this.store.pricingAgreements().filter((a) => a.customerId === this.id())
  );

  readonly livePricingCatalog = computed(() => {
    const cust = this.customer();
    if (!cust) {
      return [];
    }
    const asOf = this.clock.todayDate();
    const agreements = this.store.pricingAgreements();
    const promotions = this.store.promotions();

    return this.store.products().map((product) => ({
      product,
      breakdown: calculateEffectivePrice(product, cust, agreements, promotions, asOf)
    }));
  });

  readonly snapshotComparisons = computed(() => {
    const cust = this.customer();
    if (!cust) {
      return [];
    }
    const products = this.store.productById();
    const agreements = this.store.pricingAgreements();
    const promotions = this.store.promotions();
    const asOf = this.clock.todayDate();

    return this.customerOrders().flatMap((order) =>
      order.items
        .map((item) => {
          const product = products.get(item.productId);
          if (!product) {
            return null;
          }
          return {
            orderId: order.id,
            orderStatus: order.status,
            product,
            comparison: comparePriceSnapshot(
              item,
              product,
              cust,
              agreements,
              promotions,
              asOf
            )
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    );
  });

  ngOnInit(): void {
    this.priceSimForm.controls.target.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        // Prevent submitting a stale ID belonging to the previous target type.
        this.priceSimForm.controls.targetId.setValue('');
      });
  }

  getOrderSubtotal(orderId: string): number {
    const order = this.store.orderById().get(orderId);
    if (!order) {
      return 0;
    }
    const checked = calculateOrderLineSubtotalChecked(order.items);
    return checked.valid ? checked.subtotal : 0;
  }

  getProductName(productId: string): string {
    return this.store.productById().get(productId)?.name ?? productId;
  }

  async applyLivePriceSimulation(): Promise<void> {
    if (this.priceSimForm.invalid) {
      this.priceSimForm.markAllAsTouched();
      return;
    }
    const raw = this.priceSimForm.getRawValue();
    const validTargetIds =
      raw.target === 'PRICING_AGREEMENT'
        ? new Set(this.agreements().map((a) => a.id))
        : new Set(this.store.products().map((p) => p.id));

    if (!validTargetIds.has(raw.targetId)) {
      this.priceSimForm.controls.targetId.setValue('');
      this.priceSimForm.markAllAsTouched();
      return;
    }

    await this.store.simulateLivePriceChange({
      target: raw.target,
      targetId: raw.targetId,
      newUnitPrice: Number(raw.newUnitPrice)
    });
  }
}
