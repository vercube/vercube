import { Controller, Get, Middleware, Param } from '@vercube/core';
import { Inject } from '@vercube/di';
import { BarMiddleware } from '../middleware/BarMiddleware';
import { BarService } from '../services/BarService';

@Controller('/api/bar')
export class BarController {
  @Inject(BarService)
  private readonly gBarService!: BarService;

  @Get('/:id')
  @Middleware(BarMiddleware)
  public show(@Param('id') id: string): { id: string; name: string } {
    return { id, name: this.gBarService.name() };
  }
}
