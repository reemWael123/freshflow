import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { FRESHFLOW_API } from '../core/api/freshflow-api.contract';
import { MockFreshFlowApiService } from '../core/api/mock-freshflow-api.service';
import { OperationsStore } from '../core/state/operations.store';
import { AllocationPageComponent } from './allocation/allocation-page/allocation-page.component';
import { CustomerDetailPageComponent } from './customers/customer-detail-page/customer-detail-page.component';
import { OrderDetailPageComponent } from './orders/order-detail-page/order-detail-page.component';

describe('Code Review UI & Routing Regression Tests', () => {
  let api: MockFreshFlowApiService;
  let store: OperationsStore;

  beforeEach(async () => {
    const queryParamMap$ = new BehaviorSubject(convertToParamMap({}));

    await TestBed.configureTestingModule({
      imports: [
        AllocationPageComponent,
        CustomerDetailPageComponent,
        OrderDetailPageComponent
      ],
      providers: [
        provideRouter([]),
        { provide: FRESHFLOW_API, useExisting: MockFreshFlowApiService },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap: convertToParamMap({}) },
            queryParamMap: queryParamMap$.asObservable(),
            _queryParamMap$: queryParamMap$
          }
        }
      ]
    }).compileComponents();

    api = TestBed.inject(MockFreshFlowApiService);
    store = TestBed.inject(OperationsStore);
    api.setLatencyEnabled(false);
    await store.resetDataset();
  });

  it('AllocationPageComponent wires the unapproved-order banner button to Router.navigate and reacts to queryParamMap changes', () => {
    const router = TestBed.inject(Router);
    const navSpy = spyOn(router, 'navigate').and.resolveTo(true);
    const route = TestBed.inject(ActivatedRoute) as unknown as {
      _queryParamMap$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
    };

    const fixture = TestBed.createComponent(AllocationPageComponent);
    fixture.detectChanges();

    // Emit reactive queryParam change selecting PENDING_REVIEW order ORD-1001
    route._queryParamMap$.next(convertToParamMap({ orderId: 'ORD-1001', itemId: 'OI-2' }));
    fixture.detectChanges();

    expect(fixture.componentInstance.selectedOrderId()).toBe('ORD-1001');
    expect(fixture.componentInstance.selectedItemId()).toBe('OI-2');

    // Click the banner action button ("Open ORD-1001 Review") and confirm Router.navigate is called
    const el = fixture.nativeElement as HTMLElement;
    const bannerBtn = Array.from(el.querySelectorAll('ff-alert-banner button')).find((b) =>
      b.textContent?.includes('Open ORD-1001 Review')
    ) as HTMLButtonElement | undefined;
    expect(bannerBtn).toBeDefined();
    bannerBtn!.click();
    expect(navSpy).toHaveBeenCalledWith(['/orders', 'ORD-1001']);
  });

  it('CustomerDetailPageComponent resets targetId on target switch, blocks stale ID submission, and renders livePricingCatalog', async () => {
    const simSpy = spyOn(store, 'simulateLivePriceChange').and.callThrough();

    const fixture = TestBed.createComponent(CustomerDetailPageComponent);
    fixture.componentRef.setInput('id', 'CUST-001');
    fixture.detectChanges();

    const comp = fixture.componentInstance;
    const agrId = comp.agreements()[0].id;
    comp.priceSimForm.patchValue({
      target: 'PRICING_AGREEMENT',
      targetId: agrId,
      newUnitPrice: 99
    });
    expect(comp.priceSimForm.controls.targetId.value).toBe(agrId);

    // Switching target to PRODUCT_BASE_PRICE MUST reset targetId to ''
    comp.priceSimForm.controls.target.setValue('PRODUCT_BASE_PRICE');
    expect(comp.priceSimForm.controls.targetId.value).toBe('');
    expect(comp.priceSimForm.invalid).toBeTrue();

    // Even if a stale agreement ID is forced directly into targetId, defensive guard blocks API submission
    comp.priceSimForm.controls.targetId.setValue(agrId, { emitEvent: false });
    await comp.applyLivePriceSimulation();
    expect(simSpy).not.toHaveBeenCalled();
    expect(comp.priceSimForm.controls.targetId.value).toBe('');

    // Verify livePricingCatalog is rendered in the DOM
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Live Effective Pricing Catalog');
    expect(comp.livePricingCatalog().length).toBeGreaterThan(0);
  });

  it('OrderDetailPageComponent matches priceComparisons by orderItemId rather than array index', () => {
    // Simulate a missing product on OI-1 so priceComparisons only contains OI-2
    const realDetails = store.getOrderDetailsView('ORD-1001')!;
    const shiftedDetails = {
      ...realDetails,
      priceComparisons: realDetails.priceComparisons.filter((c) => c.orderItemId === 'OI-2')
    };
    spyOn(store, 'getOrderDetailsView').and.returnValue(shiftedDetails);

    const fixture = TestBed.createComponent(OrderDetailPageComponent);
    fixture.componentRef.setInput('id', 'ORD-1001');
    fixture.detectChanges();

    const map = fixture.componentInstance.priceComparisonByItemId();
    expect(map.get('OI-1')).toBeUndefined();
    expect(map.get('OI-2')?.orderItemId).toBe('OI-2');
    expect(map.get('OI-2')?.unitPriceSnapshot).toBe(40);
  });
});
