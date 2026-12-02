import { Routes } from '@angular/router';
import { AppShellComponent } from './layout/app-shell/app-shell.component';

export const routes: Routes = [
  {
    path: '',
    component: AppShellComponent,
    children: [
      {
        path: '',
        pathMatch: 'full',
        redirectTo: 'dashboard'
      },
      {
        path: 'dashboard',
        title: 'Dashboard — FreshFlow',
        loadComponent: () =>
          import('./features/dashboard/dashboard-page/dashboard-page.component').then(
            (m) => m.DashboardPageComponent
          )
      },
      {
        path: 'orders',
        title: 'Orders — FreshFlow',
        loadComponent: () =>
          import('./features/orders/orders-list-page/orders-list-page.component').then(
            (m) => m.OrdersListPageComponent
          )
      },
      {
        path: 'orders/:id',
        title: 'Order Detail — FreshFlow',
        loadComponent: () =>
          import('./features/orders/order-detail-page/order-detail-page.component').then(
            (m) => m.OrderDetailPageComponent
          )
      },
      {
        path: 'inventory',
        title: 'Inventory & Batches — FreshFlow',
        loadComponent: () =>
          import('./features/inventory/inventory-page/inventory-page.component').then(
            (m) => m.InventoryPageComponent
          )
      },
      {
        path: 'allocation',
        title: 'Batch Allocation — FreshFlow',
        loadComponent: () =>
          import('./features/allocation/allocation-page/allocation-page.component').then(
            (m) => m.AllocationPageComponent
          )
      },
      {
        path: 'customers',
        title: 'Customers & Credit — FreshFlow',
        loadComponent: () =>
          import('./features/customers/customers-list-page/customers-list-page.component').then(
            (m) => m.CustomersListPageComponent
          )
      },
      {
        path: 'customers/:id',
        title: 'Customer Detail — FreshFlow',
        loadComponent: () =>
          import('./features/customers/customer-detail-page/customer-detail-page.component').then(
            (m) => m.CustomerDetailPageComponent
          )
      },
      {
        path: 'fulfillment',
        title: 'Fulfillment & Dispatch — FreshFlow',
        loadComponent: () =>
          import('./features/fulfillment/fulfillment-page/fulfillment-page.component').then(
            (m) => m.FulfillmentPageComponent
          )
      },
      {
        path: 'substitutions',
        title: 'Substitutions — FreshFlow',
        loadComponent: () =>
          import('./features/substitutions/substitutions-page/substitutions-page.component').then(
            (m) => m.SubstitutionsPageComponent
          )
      },
      {
        path: '**',
        title: 'Not Found — FreshFlow',
        loadComponent: () =>
          import('./shared/components/not-found/not-found-page.component').then(
            (m) => m.NotFoundPageComponent
          )
      }
    ]
  }
];
