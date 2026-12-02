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
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { calculateEffectivePrice } from '../../../core/domain';
import { SubstitutionStatus } from '../../../core/models';
import { ClockService } from '../../../core/services/clock.service';
import { ConfirmService } from '../../../core/state/confirm.service';
import { OperationsStore } from '../../../core/state/operations.store';
import { AlertBannerComponent } from '../../../shared/components/alert-banner/alert-banner.component';
import { EmptyStateComponent } from '../../../shared/components/empty-state/empty-state.component';
import { StatusBadgeComponent } from '../../../shared/components/status-badge/status-badge.component';
import { EgpCurrencyPipe } from '../../../shared/pipes/egp-currency.pipe';

@Component({
  selector: 'ff-substitutions-page',
  standalone: true,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    StatusBadgeComponent,
    AlertBannerComponent,
    EmptyStateComponent,
    EgpCurrencyPipe
  ],
  templateUrl: './substitutions-page.component.html',
  styleUrl: './substitutions-page.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class SubstitutionsPageComponent implements OnInit {
  readonly store = inject(OperationsStore);
  private readonly clock = inject(ClockService);
  private readonly confirm = inject(ConfirmService);
  private readonly route = inject(ActivatedRoute);
  private readonly fb = inject(FormBuilder);
  private readonly destroyRef = inject(DestroyRef);

  readonly searchQuery = signal('');
  readonly statusFilter = signal<SubstitutionStatus | 'ALL'>('ALL');
  readonly showProposalForm = signal(false);
  readonly proposalTick = signal(0);

  readonly proposalForm = this.fb.nonNullable.group({
    orderId: ['', [Validators.required]],
    orderItemId: ['', [Validators.required]],
    proposedProductId: ['', [Validators.required]],
    proposedQty: [1, [Validators.required, Validators.min(1)]],
    proposedUnitPrice: [0, [Validators.required, Validators.min(0)]]
  });

  readonly filteredSubstitutions = computed(() => {
    const q = this.searchQuery().trim().toLowerCase();
    const status = this.statusFilter();

    return this.store.substitutionEvaluations().filter((ev) => {
      if (status !== 'ALL' && ev.substitution.status !== status) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        ev.substitution.id.toLowerCase().includes(q) ||
        ev.substitution.orderId.toLowerCase().includes(q) ||
        ev.requestedProduct.name.toLowerCase().includes(q) ||
        ev.proposedProduct.name.toLowerCase().includes(q)
      );
    });
  });

  readonly openOrders = computed(() =>
    this.store.orders().filter((o) => o.status !== 'FULFILLED')
  );

  readonly selectedOrderItems = computed(() => {
    this.proposalTick();
    const oid = this.proposalForm.controls.orderId.value;
    return this.store.orderById().get(oid)?.items ?? [];
  });

  readonly selectedOrderItem = computed(() => {
    this.proposalTick();
    const itemId = this.proposalForm.controls.orderItemId.value;
    return this.selectedOrderItems().find((i) => i.id === itemId) ?? null;
  });

  readonly candidateReplacementProducts = computed(() => {
    const item = this.selectedOrderItem();
    const reqProduct = item ? this.store.productById().get(item.productId) : null;
    const recommendedIds = new Set(reqProduct?.substitutableWith ?? []);

    return this.store
      .products()
      .filter((p) => p.active && p.id !== item?.productId)
      .map((product) => ({
        product,
        recommended: recommendedIds.has(product.id)
      }))
      .sort((a, b) => Number(b.recommended) - Number(a.recommended));
  });

  readonly previewPriceImpact = computed(() => {
    this.proposalTick();
    const item = this.selectedOrderItem();
    if (!item) {
      return null;
    }
    const qty = Number(this.proposalForm.controls.proposedQty.value || 0);
    const price = Number(this.proposalForm.controls.proposedUnitPrice.value || 0);
    const originalTotal = item.requestedQty * item.unitPriceSnapshot;
    const proposedTotal = qty * price;
    return {
      originalTotal,
      proposedTotal,
      delta: proposedTotal - originalTotal
    };
  });

  ngOnInit(): void {
    this.route.queryParamMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((qp) => {
        const orderParam = qp.get('orderId');
        if (orderParam) {
          this.proposalForm.controls.orderId.setValue(orderParam);
          this.onOrderChanged(orderParam);
          this.showProposalForm.set(true);
        }
      });

    this.proposalForm.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.proposalTick.update((n) => n + 1));
  }

  onOrderChanged(orderId: string): void {
    const order = this.store.orderById().get(orderId);
    const progress = this.store.getOrderLineProgress(orderId);
    const firstItem = order?.items[0] ?? null;
    const firstProgress = firstItem
      ? progress.find((lp) => lp.orderItemId === firstItem.id)
      : null;
    this.proposalForm.patchValue({
      orderItemId: firstItem?.id ?? '',
      proposedQty: firstProgress && firstProgress.remainingQty > 0 ? firstProgress.remainingQty : (firstItem?.requestedQty ?? 1),
      proposedProductId: ''
    });
    this.proposalTick.update((n) => n + 1);
  }

  onOrderItemChanged(itemId: string): void {
    const orderId = this.proposalForm.controls.orderId.value;
    const item = this.selectedOrderItems().find((i) => i.id === itemId);
    const lp = this.store.getOrderLineProgress(orderId).find((p) => p.orderItemId === itemId);
    if (item) {
      this.proposalForm.patchValue({
        proposedQty: lp && lp.remainingQty > 0 ? lp.remainingQty : item.requestedQty,
        proposedProductId: ''
      });
    }
    this.proposalTick.update((n) => n + 1);
  }

  onProposedProductChanged(productId: string): void {
    const order = this.store.orderById().get(this.proposalForm.controls.orderId.value);
    const customer = order ? this.store.customerById().get(order.customerId) : null;
    const product = this.store.productById().get(productId);
    if (customer && product) {
      const calc = calculateEffectivePrice(
        product,
        customer,
        this.store.pricingAgreements(),
        this.store.promotions(),
        this.clock.todayDate()
      );
      this.proposalForm.controls.proposedUnitPrice.setValue(calc.effectiveUnitPrice);
    }
    this.proposalTick.update((n) => n + 1);
  }

  getProductName(productId: string): string {
    return this.store.productById().get(productId)?.name ?? productId;
  }

  async submitProposal(): Promise<void> {
    if (this.proposalForm.invalid) {
      this.proposalForm.markAllAsTouched();
      return;
    }
    const raw = this.proposalForm.getRawValue();
    const res = await this.store.proposeSubstitution({
      orderId: raw.orderId,
      orderItemId: raw.orderItemId,
      proposedProductId: raw.proposedProductId,
      proposedQty: Number(raw.proposedQty),
      proposedUnitPrice: Number(raw.proposedUnitPrice)
    });
    if (res.ok) {
      this.showProposalForm.set(false);
    }
  }

  async decideSubstitution(
    subId: string,
    decision: 'APPROVED' | 'REJECTED'
  ): Promise<void> {
    const ok = await this.confirm.confirm({
      title: `${decision === 'APPROVED' ? 'Approve' : 'Reject'} Substitution ${subId}`,
      message:
        decision === 'APPROVED'
          ? 'Customer approval is recorded as an explicit state. Replacement stock is NOT allocated automatically — allocate eligible batches separately.'
          : 'Rejecting keeps the originally requested product active on the order line.',
      confirmLabel: decision === 'APPROVED' ? 'Approve Substitution' : 'Reject Substitution',
      tone: decision === 'APPROVED' ? 'primary' : 'danger'
    });
    if (ok) {
      await this.store.updateSubstitutionStatus({
        substitutionId: subId,
        status: decision
      });
    }
  }
}
