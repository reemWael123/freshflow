import { ApplicationConfig, provideZoneChangeDetection } from '@angular/core';
import { provideClientHydration, withEventReplay } from '@angular/platform-browser';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { routes } from './app.routes';
import { FRESHFLOW_API } from './core/api/freshflow-api.contract';
import { MockFreshFlowApiService } from './core/api/mock-freshflow-api.service';

export const appConfig: ApplicationConfig = {
  providers: [
    provideZoneChangeDetection({ eventCoalescing: true }),
    provideRouter(routes, withComponentInputBinding()),
    provideClientHydration(withEventReplay()),
    { provide: FRESHFLOW_API, useExisting: MockFreshFlowApiService }
  ]
};
