import { Injectable } from '@vercube/di';

@Injectable()
export class BarService {
  public name(): string {
    return 'bar';
  }
}
