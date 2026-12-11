/**
 * A system that adds others while it initializes must not stop the world from
 * initializing the rest. addSystem re-sorts the list in place, and walking the
 * live list skipped the systems the sort moved past: Roboball's robot system
 * adds two helpers in onInitialize, and Physics and SpotLight at the end of the
 * list never started, so ecs never stepped physics in that game.
 */
import { describe, expect, it } from 'vitest';
import { EventBus, System, World } from '..';

class Helper extends System {
  protected onInitialize(): void {
    this.priority = 50;
  }
}
class HelperTwo extends System {
  protected onInitialize(): void {
    this.priority = 40;
  }
}
class Parent extends System {
  protected onInitialize(): void {
    this.world!.addSystem(new Helper(this.eventBus));
    this.world!.addSystem(new HelperTwo(this.eventBus));
  }
}
class Tail extends System {}
class Remover extends System {
  protected onShutdown(): void {
    const tail = this.world!.getSystem(Tail);
    if (tail) this.world!.removeSystem(tail);
  }
}

describe('World: systems added or removed while the world starts or stops', () => {
  it('every system is initialized, even when one adds others in onInitialize', () => {
    const bus = new EventBus();
    const world = new World({ eventBus: bus });
    world.addSystem(new Parent(bus));
    const tails = [new Tail(bus), new Tail(bus), new Tail(bus)];
    for (const t of tails) world.addSystem(t);
    world.initialize();
    expect(world.getSystems().every((s) => s.initialized)).toBe(true);
    expect(world.getSystems()).toHaveLength(6);
  });

  it('every system is shut down, even when one removes another in onShutdown', () => {
    const bus = new EventBus();
    const world = new World({ eventBus: bus });
    const others = [new Remover(bus), new Tail(bus), new Tail(bus)];
    for (const s of others) world.addSystem(s);
    world.initialize();
    world.shutdown();
    expect(others.every((s) => !s.initialized)).toBe(true);
  });
});
